import { describe, expect, test } from 'bun:test';
import type { BinanceFuturesClient } from '../src/binance/client.ts';
import {
  KlineStreamManager,
  normalizeKlineWsBaseUrl,
  parseKlineStreamMessage,
} from '../src/binance/stream.ts';
import { AppDatabase } from '../src/db/database.ts';
import { MarketScanner } from '../src/services/scanner.ts';
import { filterWatchlist } from '../src/strategy/screener.ts';
import type { Candle, SignalRecord, SymbolFilter, Ticker24h } from '../src/types.ts';

function buildUptrendSeed(count = 33): Candle[] {
  const candles: Candle[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const isUp = i % 2 === 0;
    const open = price;
    const close = isUp ? price + 0.4 : price - 0.1;
    const high = Math.max(open, close) + 0.2;
    const low = Math.min(open, close) - 0.2;
    candles.push({
      openTime: i * 900_000,
      open,
      high,
      low,
      close,
      volume: 1000,
      closeTime: (i + 1) * 900_000 - 1,
      quoteVolume: 100_000,
    });
    price = close;
  }
  return candles;
}

describe('parseKlineStreamMessage', () => {
  test('parses open and closed kline events and ignores invalid payloads', () => {
    const openPayload = JSON.stringify({
      stream: 'btcusdt@kline_15m',
      data: {
        e: 'kline',
        s: 'BTCUSDT',
        k: {
          t: 1700000000000,
          T: 1700000899999,
          o: '90000.0',
          h: '90500.0',
          l: '89900.0',
          c: '90400.0',
          v: '123.45',
          q: '11111111.0',
          x: false,
        },
      },
    });

    const parsedOpen = parseKlineStreamMessage(openPayload);
    expect(parsedOpen).not.toBeNull();
    expect(parsedOpen!.symbol).toBe('BTCUSDT');
    expect(parsedOpen!.isClosed).toBe(false);
    expect(parsedOpen!.candle.close).toBe(90400);

    const closedPayload = openPayload.replace('"x":false', '"x":true');
    const parsedClosed = parseKlineStreamMessage(closedPayload);
    expect(parsedClosed).not.toBeNull();
    expect(parsedClosed!.isClosed).toBe(true);

    expect(parseKlineStreamMessage('not-json')).toBeNull();
    expect(parseKlineStreamMessage(JSON.stringify({ data: { e: 'aggTrade' } }))).toBeNull();
  });
});

describe('MarketScanner live stream integration', () => {
  test('seeds watchlist, updates stream symbols, and emits signal on closed stream candle', async () => {
    const db = new AppDatabase(':memory:');
    const seed = buildUptrendSeed(33);
    const lastClosed = seed[seed.length - 1]!;
    // Add a red pullback candle as the last closed candle, plus a forming candle at the end
    const prevRed: Candle = {
      openTime: 33 * 900_000,
      open: lastClosed.close + 0.3,
      high: lastClosed.close + 0.4,
      low: lastClosed.close - 0.9,
      close: lastClosed.close - 0.7,
      volume: 1000,
      closeTime: 34 * 900_000 - 1,
      quoteVolume: 100_000,
    };
    const formingCandle: Candle = {
      openTime: 34 * 900_000,
      open: prevRed.close,
      high: prevRed.close + 0.1,
      low: prevRed.close - 0.1,
      close: prevRed.close + 0.05,
      volume: 200,
      closeTime: 35 * 900_000 - 1,
      quoteVolume: 20_000,
    };

    const filters = new Map<string, SymbolFilter>([
      [
        'BTCUSDT',
        {
          symbol: 'BTCUSDT',
          tickSize: 0.01,
          stepSize: 0.001,
          minQty: 0.001,
          maxQty: 1000,
          minNotional: 5,
          pricePrecision: 2,
          quantityPrecision: 3,
        },
      ],
    ]);

    const tickers: Ticker24h[] = [
      {
        symbol: 'BTCUSDT',
        priceChangePercent: 12.5,
        lastPrice: formingCandle.close,
        quoteVolume: 50_000_000,
      },
    ];

    const fakeBinance = {
      async getDemoExchangeInfo() {
        return filters;
      },
      async get24hTickers() {
        return tickers;
      },
      async getKlines(_symbol: string, interval = '15m') {
        if (interval === '1h') {
          return buildUptrendSeed(25);
        }
        return [...seed, prevRed, formingCandle];
      },
    } as unknown as BinanceFuturesClient;

    let updatedStreamSymbols: string[] = [];
    const fakeStream = {
      updateSymbols(symbols: string[]) {
        updatedStreamSymbols = symbols;
      },
      stop() {},
      getStatus() {
        return {
          connected: true,
          watchedCount: updatedStreamSymbols.length,
          watchedSymbols: updatedStreamSymbols,
          lastEventAt: null,
        };
      },
    } as unknown as KlineStreamManager;

    const emittedSignals: SignalRecord[] = [];
    const scanner = new MarketScanner(
      fakeBinance,
      db,
      {
        onSignal: async (sig) => {
          emittedSignals.push(sig);
        },
      },
      { streamManager: fakeStream },
    );

    const summary = await scanner.runScanCycle();
    expect(summary.gainers).toHaveLength(1);
    expect(updatedStreamSymbols).toEqual(['BTCUSDT']);
    expect(emittedSignals).toHaveLength(0);

    // Now simulate WebSocket closing candle #34 with a Bullish Engulfing momentum candle
    const closedStreamCandle: Candle = {
      openTime: 34 * 900_000,
      open: prevRed.close - 0.05,
      high: prevRed.open + 0.65,
      low: prevRed.close - 0.1,
      close: prevRed.open + 0.6,
      volume: 2200,
      closeTime: 35 * 900_000 - 1,
      quoteVolume: 220_000,
    };

    const sig = await scanner.handleClosedCandle('BTCUSDT', closedStreamCandle);
    expect(sig).not.toBeNull();
    expect(sig!.pattern).toBe('BULLISH_ENGULFING');
    expect(emittedSignals).toHaveLength(1);

    // Duplicate closed event for same openTime must not emit twice
    const dup = await scanner.handleClosedCandle('BTCUSDT', closedStreamCandle);
    expect(dup).toBeNull();
    expect(emittedSignals).toHaveLength(1);

    db.close();
  });
});

describe('filterWatchlist symbol hygiene', () => {
  test('excludes non-ASCII symbols while keeping alphanumeric USDT pairs', () => {
    const tradable = new Set(['BTCUSDT', '1000PEPEUSDT', '我踏马来了USDT']);
    const tickers: Ticker24h[] = [
      { symbol: 'BTCUSDT', priceChangePercent: 10, lastPrice: 90000, quoteVolume: 100_000_000 },
      { symbol: '1000PEPEUSDT', priceChangePercent: 12, lastPrice: 0.02, quoteVolume: 80_000_000 },
      { symbol: '我踏马来了USDT', priceChangePercent: 15, lastPrice: 0.5, quoteVolume: 90_000_000 },
    ];
    const screened = filterWatchlist(tickers, tradable, 50_000_000, 10);
    expect(screened.gainers.map((g) => g.symbol)).toEqual(['1000PEPEUSDT', 'BTCUSDT']);
  });

  test('normalizeKlineWsBaseUrl appends /market for fstream.binance.com mainnet', () => {
    expect(normalizeKlineWsBaseUrl('wss://fstream.binance.com')).toBe(
      'wss://fstream.binance.com/market',
    );
    expect(normalizeKlineWsBaseUrl('wss://fstream.binance.com/')).toBe(
      'wss://fstream.binance.com/market',
    );
    expect(normalizeKlineWsBaseUrl('wss://fstream.binance.com/market')).toBe(
      'wss://fstream.binance.com/market',
    );
    expect(normalizeKlineWsBaseUrl('wss://fstream.binancefuture.com')).toBe(
      'wss://fstream.binancefuture.com',
    );
  });
});

describe('MarketScanner manual watch 1h lifecycle', () => {
  test('adds manual watch, allows sideways BTC, removes on signal, and expires after 1h', async () => {
    const db = new AppDatabase(':memory:');
    const seed = buildUptrendSeed(33);
    const lastClosed = seed[seed.length - 1]!;
    const prevRed: Candle = {
      openTime: 33 * 900_000,
      open: lastClosed.close + 0.3,
      high: lastClosed.close + 0.4,
      low: lastClosed.close - 0.9,
      close: lastClosed.close - 0.7,
      volume: 1000,
      closeTime: 34 * 900_000 - 1,
      quoteVolume: 100_000,
    };
    const formingCandle: Candle = {
      openTime: 34 * 900_000,
      open: prevRed.close,
      high: prevRed.close + 0.1,
      low: prevRed.close - 0.1,
      close: prevRed.close + 0.05,
      volume: 200,
      closeTime: 35 * 900_000 - 1,
      quoteVolume: 20_000,
    };

    const filters = new Map<string, SymbolFilter>([
      [
        'SOLUSDT',
        {
          symbol: 'SOLUSDT',
          tickSize: 0.01,
          stepSize: 0.1,
          minQty: 0.1,
          maxQty: 1000,
          minNotional: 5,
          pricePrecision: 2,
          quantityPrecision: 1,
        },
      ],
      [
        'ETHUSDT',
        {
          symbol: 'ETHUSDT',
          tickSize: 0.01,
          stepSize: 0.01,
          minQty: 0.01,
          maxQty: 1000,
          minNotional: 5,
          pricePrecision: 2,
          quantityPrecision: 2,
        },
      ],
    ]);

    const fakeBinance = {
      async getDemoExchangeInfo() {
        return filters;
      },
      async getKlines(_symbol: string, interval = '15m') {
        if (interval === '1h') return buildUptrendSeed(25);
        return [...seed, prevRed, formingCandle];
      },
    } as unknown as BinanceFuturesClient;

    let watched: string[] = [];
    const fakeStream = {
      updateSymbols(symbols: string[]) {
        watched = symbols;
      },
      stop() {},
      getStatus() {
        return { connected: true, watchedCount: watched.length, watchedSymbols: watched, lastEventAt: null };
      },
    } as unknown as KlineStreamManager;

    const expiredSymbols: string[] = [];
    const emitted: SignalRecord[] = [];
    const scanner = new MarketScanner(
      fakeBinance,
      db,
      {
        onSignal: async (sig) => {
          emitted.push(sig);
        },
        onManualWatchExpired: async (item) => {
          expiredSymbols.push(item.symbol);
        },
      },
      { streamManager: fakeStream },
    );

    const now = Date.now();
    await scanner.addManualWatch('sol', 'LONG', 3_600_000, now);
    await scanner.addManualWatch('ETHUSDT', 'SHORT', 3_600_000, now);
    expect([...watched].sort()).toEqual(['ETHUSDT', 'SOLUSDT']);

    // Signal triggers on SOLUSDT -> auto-removes SOLUSDT from manual watch & stream
    const closedStreamCandle: Candle = {
      openTime: 34 * 900_000,
      open: prevRed.close - 0.05,
      high: prevRed.open + 0.65,
      low: prevRed.close - 0.1,
      close: prevRed.open + 0.6,
      volume: 2200,
      closeTime: 35 * 900_000 - 1,
      quoteVolume: 220_000,
    };
    const sig = await scanner.handleClosedCandle('SOLUSDT', closedStreamCandle);
    expect(sig).not.toBeNull();
    expect(emitted).toHaveLength(1);
    expect(db.getActiveManualWatches(now + 1000).map((m) => m.symbol)).toEqual(['ETHUSDT']);
    expect(watched).toEqual(['ETHUSDT']);

    // After 1 hour, ETHUSDT expires without trade and notifies
    await scanner.pruneExpiredManualWatches(now + 3_600_001);
    expect(expiredSymbols).toEqual(['ETHUSDT']);
    expect(watched).toEqual([]);
    db.close();
  });
});
