import { describe, expect, test } from 'bun:test';
import type { BinanceFuturesClient } from '../src/binance/client.ts';
import { AppDatabase } from '../src/db/database.ts';
import { TradeExecutor } from '../src/services/executor.ts';
import type { SymbolFilter } from '../src/types.ts';

function makeFilter(symbol = 'SOLUSDT'): SymbolFilter {
  return {
    symbol,
    tickSize: 0.01,
    stepSize: 0.1,
    minQty: 0.1,
    maxQty: 10_000,
    minNotional: 5,
    pricePrecision: 2,
    quantityPrecision: 1,
  };
}

describe('TradeExecutor safety & dynamic risk', () => {
  test('emergency-closes position and marks signal FAILED if SL fails after retry', async () => {
    const db = new AppDatabase(':memory:');
    const sig = db.insertSignalIfNew({
      symbol: 'SOLUSDT',
      side: 'LONG',
      pattern: 'BULLISH_ENGULFING',
      candleOpenTime: 1_700_000_000_000,
      entryPrice: 100,
      stopLoss: 98,
      takeProfit: 104,
      ema21: 99,
      volumeRatio: 2,
      bodyRatio: 0.8,
    })!;

    let emergencyClosed = false;
    const fakeBinance = {
      async getDemoExchangeInfo() {
        return new Map([['SOLUSDT', makeFilter()]]);
      },
      async getUsdtBalance() {
        return { balance: 5000, availableBalance: 5000, crossUnPnl: 0 };
      },
      async getOpenPositions() {
        return [];
      },
      async setMarginType() {},
      async setLeverage() {},
      async placeMarketOrder() {
        return { orderId: 10, symbol: 'SOLUSDT', status: 'FILLED', avgPrice: '100', executedQty: '25', origQty: '25' };
      },
      async getDemoMarkPrice() {
        return 100;
      },
      async placeStopLossOrder() {
        throw new Error('SL rejected');
      },
      async closePositionMarket() {
        emergencyClosed = true;
        return { orderId: 11, symbol: 'SOLUSDT', status: 'FILLED', avgPrice: '100', executedQty: '25', origQty: '25' };
      },
    } as unknown as BinanceFuturesClient;

    const executor = new TradeExecutor(fakeBinance, db);
    const res = await executor.executeSignal(sig.id);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('emergency-closed');
    expect(emergencyClosed).toBe(true);
    expect(db.getSignalById(sig.id)?.status).toBe('FAILED');
    expect(db.getOpenTrades()).toHaveLength(0);
    db.close();
  });

  test('scales risk down during drawdown when dynamicRiskEnabled is true', async () => {
    const db = new AppDatabase(':memory:', {
      minVolumeUsd: 5_000_000,
      topN: 10,
      emaPeriod: 21,
      riskPct: 2,
      rrRatio: 6,
      leverage: 8,
      maxOpenPositions: 4,
      autoTrade: true,
      dailyMaxLossPct: 6,
      maxConsecutiveLosses: 3,
      lossCooldownMinutes: 90,
      symbolCooldownMinutes: 180,
      breakEvenAtR: 1.5,
      minSlPct: 1,
      maxNotionalEquityMult: 5,
      min24hChangePct: 5,
      max24hChangePct: 25,
      partialTpAtR: 2,
      partialTpPct: 50,
      trailingAtrMult: 2,
      minAdx: 20,
      btcRegimeFilter: true,
      dynamicRiskEnabled: true,
    });
    db.setSetting('peak_equity_usd', '5000');

    const sig = db.insertSignalIfNew({
      symbol: 'SOLUSDT',
      side: 'LONG',
      pattern: 'BULLISH_PULLBACK',
      candleOpenTime: 1_700_000_000_000,
      entryPrice: 100,
      stopLoss: 98,
      takeProfit: 112,
      ema21: 99,
      volumeRatio: 1.5,
      bodyRatio: 0.75,
    })!;

    const fakeBinance = {
      async getDemoExchangeInfo() {
        return new Map([['SOLUSDT', makeFilter()]]);
      },
      async getUsdtBalance() {
        // 16% drawdown from 5000 -> dynamic risk cuts 2% -> 1% ($42)
        return { balance: 4200, availableBalance: 4200, crossUnPnl: 0 };
      },
      async getOpenPositions() {
        return [];
      },
      async setMarginType() {},
      async setLeverage() {},
      async placeMarketOrder() {
        return { orderId: 10, symbol: 'SOLUSDT', status: 'FILLED', avgPrice: '100', executedQty: '21', origQty: '21' };
      },
      async getDemoMarkPrice() {
        return 100;
      },
      async placeStopLossOrder() {
        return { algoId: 201, symbol: 'SOLUSDT' };
      },
      async placeTakeProfitOrder() {
        return { algoId: 202, symbol: 'SOLUSDT' };
      },
    } as unknown as BinanceFuturesClient;

    const executor = new TradeExecutor(fakeBinance, db);
    const res = await executor.executeSignal(sig.id);

    expect(res.ok).toBe(true);
    expect(res.trade?.riskUsd).toBeCloseTo(42, 4);
    expect(res.trade?.quantity).toBe(21);
    db.close();
  });

  test('clamps SHORT takeProfit to a positive price when signal takeProfit is <= 0', async () => {
    const db = new AppDatabase(':memory:');
    const sig = db.insertSignalIfNew({
      symbol: 'EVAAUSDT',
      side: 'SHORT',
      pattern: 'BEARISH_MARUBOZU',
      candleOpenTime: 1_700_000_000_000,
      entryPrice: 10,
      stopLoss: 12,
      takeProfit: -2,
      ema21: 11,
      volumeRatio: 2,
      bodyRatio: 0.9,
    })!;

    let sentTpTrigger = '';
    const fakeBinance = {
      async getDemoExchangeInfo() {
        return new Map([['EVAAUSDT', makeFilter('EVAAUSDT')]]);
      },
      async getUsdtBalance() {
        return { balance: 120, availableBalance: 120, crossUnPnl: 0 };
      },
      async getOpenPositions() {
        return [];
      },
      async setMarginType() {},
      async setLeverage() {},
      async placeMarketOrder() {
        return { orderId: 10, symbol: 'EVAAUSDT', status: 'FILLED', avgPrice: '10', executedQty: '0.6', origQty: '0.6' };
      },
      async getDemoMarkPrice() {
        return 10;
      },
      async placeStopLossOrder() {
        return { algoId: 201, symbol: 'EVAAUSDT' };
      },
      async placeTakeProfitOrder(_sym: string, _side: string, triggerPrice: string) {
        sentTpTrigger = triggerPrice;
        return { algoId: 202, symbol: 'EVAAUSDT' };
      },
    } as unknown as BinanceFuturesClient;

    const executor = new TradeExecutor(fakeBinance, db);
    const res = await executor.executeSignal(sig.id);

    expect(res.ok).toBe(true);
    expect(Number(sentTpTrigger)).toBeGreaterThan(0);
    expect(Number(sentTpTrigger)).toBeCloseTo(1.5, 2);
    db.close();
  });

  test('skips execution when live mark price deviates > 1.5% from signal entryPrice', async () => {
    const db = new AppDatabase(':memory:');
    const sig = db.insertSignalIfNew({
      symbol: 'BNBUSDT',
      side: 'SHORT',
      pattern: 'BEARISH_MARUBOZU',
      candleOpenTime: 1_700_000_000_000,
      entryPrice: 462.4,
      stopLoss: 475.53,
      takeProfit: 383.65,
      ema21: 479.65,
      volumeRatio: 4.37,
      bodyRatio: 0.73,
    })!;

    let orderPlaced = false;
    const fakeBinance = {
      async getDemoExchangeInfo() {
        return new Map([['BNBUSDT', makeFilter('BNBUSDT')]]);
      },
      async getUsdtBalance() {
        return { balance: 500, availableBalance: 500, crossUnPnl: 0 };
      },
      async getOpenPositions() {
        return [];
      },
      async getDemoMarkPrice() {
        return 412.74; // ~10.7% away from signal
      },
      async placeMarketOrder() {
        orderPlaced = true;
        return { orderId: 10, symbol: 'BNBUSDT', status: 'FILLED', avgPrice: '412.74', executedQty: '0.17', origQty: '0.17' };
      },
    } as unknown as BinanceFuturesClient;

    const executor = new TradeExecutor(fakeBinance, db);
    const res = await executor.executeSignal(sig.id);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('Price deviated');
    expect(orderPlaced).toBe(false);
    expect(db.getSignalById(sig.id)?.status).toBe('SKIPPED');
    db.close();
  });

  test('caps SL distance to original riskDistance when fillPrice slips favorably on SHORT', async () => {
    const db = new AppDatabase(':memory:');
    const sig = db.insertSignalIfNew({
      symbol: 'BNBUSDT',
      side: 'SHORT',
      pattern: 'BEARISH_MARUBOZU',
      candleOpenTime: 1_700_000_000_000,
      entryPrice: 462.4,
      stopLoss: 475.53, // riskDistance = 13.13
      takeProfit: 383.65,
      ema21: 479.65,
      volumeRatio: 4.37,
      bodyRatio: 0.73,
    })!;

    let sentSlTrigger = '';
    const fakeBinance = {
      async getDemoExchangeInfo() {
        return new Map([['BNBUSDT', makeFilter('BNBUSDT')]]);
      },
      async getUsdtBalance() {
        return { balance: 500, availableBalance: 500, crossUnPnl: 0 };
      },
      async getOpenPositions() {
        return [];
      },
      async getDemoMarkPrice() {
        return 456.0; // within 1.5%
      },
      async setMarginType() {},
      async setLeverage() {},
      async placeMarketOrder() {
        return { orderId: 10, symbol: 'BNBUSDT', status: 'FILLED', avgPrice: '456.0', executedQty: '0.1', origQty: '0.1' };
      },
      async placeStopLossOrder(_sym: string, _side: string, triggerPrice: string) {
        sentSlTrigger = triggerPrice;
        return { algoId: 201, symbol: 'BNBUSDT' };
      },
      async placeTakeProfitOrder() {
        return { algoId: 202, symbol: 'BNBUSDT' };
      },
    } as unknown as BinanceFuturesClient;

    const executor = new TradeExecutor(fakeBinance, db);
    const res = await executor.executeSignal(sig.id);

    expect(res.ok).toBe(true);
    // Strict SL cap: fillPrice (456) + riskDistance (13.13) = 469.13 (tighter than 475.53)
    expect(Number(sentSlTrigger)).toBeCloseTo(469.13, 2);
    expect(res.trade?.stopLoss).toBeCloseTo(469.13, 2);
    db.close();
  });
});
