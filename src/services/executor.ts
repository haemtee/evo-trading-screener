import type { BinanceFuturesClient } from '../binance/client.ts';
import type { AppDatabase } from '../db/database.ts';
import { computeDynamicRiskPct, evaluateCircuitBreakers } from '../strategy/guards.ts';
import { calculatePositionSize, formatStep } from '../strategy/risk.ts';
import type { TradeRecord } from '../types.ts';

export interface ExecutionResult {
  ok: boolean;
  trade?: TradeRecord;
  error?: string;
  warning?: string;
}

export class TradeExecutor {
  constructor(
    private readonly binance: BinanceFuturesClient,
    private readonly db: AppDatabase,
  ) {}

  async executeSignal(signalId: number): Promise<ExecutionResult> {
    const signal = this.db.getSignalById(signalId);
    if (!signal) {
      return { ok: false, error: `Signal #${signalId} not found.` };
    }
    if (signal.status === 'EXECUTED') {
      return { ok: false, error: `Signal #${signalId} was already executed.` };
    }

    const settings = this.db.getSettings();

    try {
      const [filters, balance, openPositions] = await Promise.all([
        this.binance.getDemoExchangeInfo(),
        this.binance.getUsdtBalance(),
        this.binance.getOpenPositions(),
      ]);

      if (openPositions.length >= settings.maxOpenPositions) {
        return {
          ok: false,
          error: `Max open positions reached (${openPositions.length}/${settings.maxOpenPositions}).`,
        };
      }

      if (openPositions.some((p) => p.symbol === signal.symbol)) {
        return {
          ok: false,
          error: `Position already open for ${signal.symbol}.`,
        };
      }

      const filter = filters.get(signal.symbol);
      if (!filter) {
        return {
          ok: false,
          error: `${signal.symbol} is not tradable on Binance Futures Demo.`,
        };
      }

      const now = Date.now();
      const utcDayStart = new Date(now).setUTCHours(0, 0, 0, 0);
      const peakEquity = this.db.updatePeakEquity(balance.balance);
      const recentClosedTrades = this.db.getRecentClosedTrades(
        Math.max(5, settings.maxConsecutiveLosses),
      );
      const breaker = evaluateCircuitBreakers({
        symbol: signal.symbol,
        equity: balance.balance,
        dailyNetPnlUsd: this.db.getDailyNetPnl(utcDayStart),
        dailyMaxLossPct: settings.dailyMaxLossPct,
        recentClosedTrades,
        maxConsecutiveLosses: settings.maxConsecutiveLosses,
        lossCooldownMinutes: settings.lossCooldownMinutes,
        lastSymbolLoss: this.db.getLastClosedLossForSymbol(signal.symbol),
        symbolCooldownMinutes: settings.symbolCooldownMinutes,
        now,
      });

      if (!breaker.allowed) {
        this.db.updateSignalStatus(signal.id, 'SKIPPED');
        return {
          ok: false,
          error: breaker.reason ?? 'Blocked by circuit breaker.',
        };
      }

      const effectiveRiskPct = settings.dynamicRiskEnabled
        ? computeDynamicRiskPct({
            baseRiskPct: settings.riskPct,
            equity: balance.balance,
            peakEquity,
            recentClosedTrades,
          })
        : settings.riskPct;

      const sizing = calculatePositionSize({
        equity: balance.balance,
        availableBalance: balance.availableBalance,
        riskPct: effectiveRiskPct,
        leverage: settings.leverage,
        entryPrice: signal.entryPrice,
        stopLoss: signal.stopLoss,
        stepSize: filter.stepSize,
        minQty: filter.minQty,
        maxQty: filter.maxQty,
        maxNotionalEquityMult: settings.maxNotionalEquityMult,
        minNotional: filter.minNotional,
      });

      if (sizing.rejectedReason || sizing.quantity <= 0) {
        return {
          ok: false,
          error: sizing.rejectedReason ?? 'Position size rejected.',
        };
      }

      // Pre-entry price deviation guard: abort if live mark price moved > 1.5% from signal
      const liveMark = await this.binance.getDemoMarkPrice(signal.symbol);
      if (Number.isFinite(liveMark) && liveMark > 0 && signal.entryPrice > 0) {
        const deviationPct = Math.abs(liveMark - signal.entryPrice) / signal.entryPrice;
        if (deviationPct > 0.015) {
          this.db.updateSignalStatus(signal.id, 'SKIPPED');
          return {
            ok: false,
            error: `Price deviated ${(deviationPct * 100).toFixed(2)}% from signal (${signal.entryPrice} -> ${liveMark}); execution skipped.`,
          };
        }
      }

      await this.binance.setMarginType(signal.symbol, 'ISOLATED');
      await this.binance.setLeverage(signal.symbol, settings.leverage);

      const entrySide: 'BUY' | 'SELL' = signal.side === 'LONG' ? 'BUY' : 'SELL';
      const closeSide: 'BUY' | 'SELL' = signal.side === 'LONG' ? 'SELL' : 'BUY';

      const qtyStr = formatStep(sizing.quantity, filter.stepSize);
      const entryOrder = await this.binance.placeMarketOrder(signal.symbol, entrySide, qtyStr);

      const fillPrice =
        Number(entryOrder.avgPrice) > 0
          ? Number(entryOrder.avgPrice)
          : await this.binance.getDemoMarkPrice(signal.symbol);

      // Re-anchor SL/TP and enforce strict SL risk cap so fill slippage never widens SL beyond riskDistance
      const riskDistance = Math.abs(signal.entryPrice - signal.stopLoss);
      let adjustedSl = signal.stopLoss;
      let adjustedTp = signal.takeProfit;

      if (signal.side === 'LONG') {
        adjustedSl = Math.max(adjustedSl, fillPrice - riskDistance);
        if (adjustedSl >= fillPrice) {
          adjustedSl = fillPrice - riskDistance;
        }
        if (adjustedTp <= fillPrice) {
          adjustedTp = fillPrice + riskDistance * settings.rrRatio;
        }
      } else {
        adjustedSl = Math.min(adjustedSl, fillPrice + riskDistance);
        if (adjustedSl <= fillPrice) {
          adjustedSl = fillPrice + riskDistance;
        }
        if (adjustedTp >= fillPrice) {
          adjustedTp = fillPrice - riskDistance * settings.rrRatio;
        }
        adjustedTp = Math.max(filter.tickSize, fillPrice * 0.15, adjustedTp);
      }

      const slPriceStr = formatStep(adjustedSl, filter.tickSize);
      const tpPriceStr = formatStep(adjustedTp, filter.tickSize);

      let slOrderId: string | null = null;
      let tpOrderId: string | null = null;
      let finalSlPrice = Number(slPriceStr);
      const warnings: string[] = [];

      try {
        const slOrder = await this.binance.placeStopLossOrder(signal.symbol, closeSide, slPriceStr);
        slOrderId = String(slOrder.algoId);
      } catch (firstErr) {
        // Retry once with fresh mark price before emergency-closing the position
        try {
          const freshMark = await this.binance.getDemoMarkPrice(signal.symbol);
          const retrySl =
            signal.side === 'LONG'
              ? Math.min(adjustedSl, freshMark - riskDistance)
              : Math.max(adjustedSl, freshMark + riskDistance);
          const retrySlStr = formatStep(retrySl, filter.tickSize);
          const slOrder = await this.binance.placeStopLossOrder(signal.symbol, closeSide, retrySlStr);
          slOrderId = String(slOrder.algoId);
          finalSlPrice = Number(retrySlStr);
        } catch (retryErr) {
          const signedQty = signal.side === 'LONG' ? sizing.quantity : -sizing.quantity;
          try {
            await this.binance.closePositionMarket(signal.symbol, signedQty, String(filter.stepSize));
          } catch {
            // Best-effort emergency close
          }
          this.db.updateSignalStatus(signal.id, 'FAILED');
          const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
          return {
            ok: false,
            error: `SL order failed after retry (${firstMsg}; ${msg}); position emergency-closed.`,
          };
        }
      }

      try {
        const tpOrder = await this.binance.placeTakeProfitOrder(signal.symbol, closeSide, tpPriceStr);
        tpOrderId = String(tpOrder.algoId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`TP order failed (${msg})`);
      }

      const trade = this.db.createTrade({
        signalId: signal.id,
        symbol: signal.symbol,
        side: signal.side,
        quantity: sizing.quantity,
        entryPrice: fillPrice,
        stopLoss: finalSlPrice,
        takeProfit: Number(tpPriceStr),
        riskUsd: sizing.quantity * Math.abs(fillPrice - finalSlPrice),
        leverage: settings.leverage,
        entryOrderId: String(entryOrder.orderId),
        slOrderId,
        tpOrderId,
      });

      this.db.updateSignalStatus(signal.id, 'EXECUTED');

      return {
        ok: true,
        trade,
        warning: warnings.length > 0 ? warnings.join('; ') : undefined,
      };
    } catch (err) {
      this.db.updateSignalStatus(signal.id, 'FAILED');
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }
}
