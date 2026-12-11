import { Bot, InlineKeyboard } from 'grammy';
import type { BinanceFuturesClient, UserTrade } from '../binance/client.ts';
import type { AppDatabase } from '../db/database.ts';
import type { TradeExecutor } from '../services/executor.ts';
import {
  type ClosedTradeSummary,
  type MarketScanner,
  summarizeClosedUserTrades,
} from '../services/scanner.ts';
import type { Candle, ManualWatchItem, Side, SignalRecord, WatchlistItem } from '../types.ts';

export interface TelegramBotDeps {
  token: string;
  adminChatId: number;
  db: AppDatabase;
  binance: BinanceFuturesClient;
  executor: TradeExecutor;
  isLive?: boolean;
}

export const ADMIN_BOT_COMMANDS = [
  { command: 'start', description: 'Show bot overview & commands' },
  { command: 'status', description: 'Show scanner, stream & risk settings' },
  { command: 'watchlist', description: 'Show Top Gainers & Losers watchlist' },
  { command: 'wbuy', description: 'Watch a coin for LONG for 1 hour' },
  { command: 'wsell', description: 'Watch a coin for SHORT for 1 hour' },
  { command: 'scan', description: 'Run immediate 15m screener scan' },
  { command: 'balance', description: 'Show Binance Futures Demo USDT balance' },
  { command: 'positions', description: 'Show open demo positions & Close buttons' },
  { command: 'history', description: 'Show recent signals & demo trades' },
  { command: 'autotrade', description: 'Toggle auto-trading (on | off)' },
  { command: 'scanner', description: 'Toggle 15m scanner & stream (on | off)' },
  { command: 'setrisk', description: 'Set risk % per trade (0.25 - 10)' },
  { command: 'setrr', description: 'Set take profit R:R ratio (1 - 10)' },
  { command: 'setleverage', description: 'Set futures leverage (1 - 20)' },
  { command: 'setmaxpos', description: 'Set max open positions (1 - 20)' },
  { command: 'setdailyloss', description: 'Set daily max loss % (0.5 - 20)' },
  { command: 'setbe', description: 'Set break-even R trigger (0 = off, 0.5 - 5)' },
  { command: 'setadx', description: 'Set min ADX filter (0 = off, 10 - 50)' },
  { command: 'setminvol', description: 'Set min 24h volume in USD (min 1000000)' },
  { command: 'preset', description: 'Apply preset (growth10x | conservative)' },
  { command: 'help', description: 'Show command reference' },
] as const;

export function isAdminUpdate(
  chatId: number | undefined,
  fromId: number | undefined,
  adminChatId: number,
): boolean {
  return chatId === adminChatId && fromId === adminChatId;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatUsd(val: number): string {
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `$${(val / 1_000).toFixed(1)}K`;
  return `$${val.toFixed(2)}`;
}

function formatPrice(val: number): string {
  if (val >= 100) return val.toFixed(2);
  if (val >= 1) return val.toFixed(4);
  return val.toFixed(6);
}

export function formatDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 1) return `${Math.floor(safeMs / 1000)}s`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export interface RangeSummary1h {
  high: number;
  low: number;
  highPct: number;
  lowPct: number;
  changePct: number;
}

export function summarize1hRange(candles: Candle[], referencePrice: number): RangeSummary1h | null {
  if (candles.length === 0 || referencePrice <= 0) return null;
  let high = -Infinity;
  let low = Infinity;
  for (const c of candles) {
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
  }
  const firstOpen = candles[0]!.open;
  const lastClose = candles[candles.length - 1]!.close;
  const highPct = ((high - referencePrice) / referencePrice) * 100;
  const lowPct = ((low - referencePrice) / referencePrice) * 100;
  const changePct = firstOpen > 0 ? ((lastClose - firstOpen) / firstOpen) * 100 : 0;
  return { high, low, highPct, lowPct, changePct };
}

export function formatClosedTradeMessage(summary: ClosedTradeSummary): string {
  const pnlStr =
    summary.pnlUsd !== null
      ? `${summary.pnlUsd >= 0 ? '+' : ''}$${summary.pnlUsd.toFixed(2)}`
      : 'N/A';
  const feeStr = summary.feeUsd !== null ? `$${summary.feeUsd.toFixed(4)}` : 'N/A';
  const netStr =
    summary.netPnlUsd !== null
      ? `${summary.netPnlUsd >= 0 ? '+' : ''}$${summary.netPnlUsd.toFixed(2)}`
      : 'N/A';
  const closeStr = summary.closePrice !== null ? formatPrice(summary.closePrice) : 'N/A';

  return [
    `🔔 <b>Position Closed: ${summary.symbol}</b> (${summary.side})`,
    `Open Price: <code>${formatPrice(summary.entryPrice)}</code>`,
    `Close Price: <code>${closeStr}</code>`,
    `Realized PnL: <b>${pnlStr}</b> | Fee: <b>${feeStr}</b>`,
    `Net PnL: <b>${netStr}</b> | Duration: <b>${formatDuration(summary.durationMs)}</b>`,
  ].join('\n');
}

export function formatWatchlistMessage(
  gainers: WatchlistItem[],
  losers: WatchlistItem[],
  minVolumeUsd = 5_000_000,
  manualWatches: ManualWatchItem[] = [],
  now = Date.now(),
): string {
  const lines: string[] = [
    `📊 <b>Futures Screener Watchlist (24h Vol &gt; ${formatUsd(minVolumeUsd)})</b>\n`,
  ];

  if (manualWatches.length > 0) {
    lines.push('⏱️ <b>MANUAL WATCH (1H)</b>');
    manualWatches.forEach((m, idx) => {
      const rem = formatDuration(Math.max(0, m.expiresAt - now));
      const sideBadge = m.side === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      lines.push(`  ${idx + 1}. <b>${m.symbol}</b> (${sideBadge}) | ${rem} left`);
    });
    lines.push('');
  }

  lines.push('🟢 <b>TOP GAINERS (LONG)</b>');
  if (gainers.length === 0) {
    lines.push('  <i>No eligible gainers</i>');
  } else {
    gainers.forEach((g, idx) => {
      lines.push(
        `  ${idx + 1}. <b>${g.symbol}</b> | +${g.priceChangePct.toFixed(2)}% | Vol ${formatUsd(g.quoteVolume)} | ${formatPrice(g.lastPrice)}`,
      );
    });
  }

  lines.push('\n🔴 <b>TOP LOSERS (SHORT)</b>');
  if (losers.length === 0) {
    lines.push('  <i>No eligible losers</i>');
  } else {
    losers.forEach((l, idx) => {
      lines.push(
        `  ${idx + 1}. <b>${l.symbol}</b> | ${l.priceChangePct.toFixed(2)}% | Vol ${formatUsd(l.quoteVolume)} | ${formatPrice(l.lastPrice)}`,
      );
    });
  }

  return lines.join('\n');
}

export function buildChartLinks(
  symbol: string,
  isLive = false,
): {
  tradingViewUrl: string;
  binanceUrl: string;
  binanceDemoUrl: string;
} {
  const sym = encodeURIComponent(symbol.toUpperCase());
  const binanceDemoUrl = `https://demo.binance.com/en/futures/${sym}`;
  const binanceUrl = isLive ? `https://www.binance.com/en/futures/${sym}` : binanceDemoUrl;
  return {
    tradingViewUrl: `https://www.tradingview.com/chart/?symbol=BINANCE:${sym}.P&interval=15`,
    binanceUrl,
    binanceDemoUrl,
  };
}

export function formatSignalMessage(
  signal: SignalRecord,
  riskPct: number,
  rrRatio: number,
  isLive = false,
): string {
  const sideIcon = signal.side === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
  const patternLabel = signal.pattern.replace('_', ' ');
  const { tradingViewUrl, binanceUrl } = buildChartLinks(signal.symbol, isLive);
  const binanceLabel = isLive ? 'Binance Futures' : 'Binance Demo';
  return [
    `🚨 <b>15m Momentum Signal #${signal.id}</b>`,
    ``,
    `Pair: <b>${signal.symbol}</b> (${sideIcon})`,
    `Pattern: <b>${patternLabel}</b>`,
    `Entry: <code>${formatPrice(signal.entryPrice)}</code>`,
    `Stop Loss: <code>${formatPrice(signal.stopLoss)}</code>`,
    `Take Profit (${rrRatio}R): <code>${formatPrice(signal.takeProfit)}</code>`,
    `EMA(21): <code>${formatPrice(signal.ema21)}</code>`,
    `Vol Ratio: <b>${signal.volumeRatio.toFixed(2)}x</b> | Body: <b>${(signal.bodyRatio * 100).toFixed(0)}%</b>`,
    `Risk Setting: <b>${riskPct}%</b>`,
    `Chart (15m): <a href="${tradingViewUrl}">TradingView 15m</a> | <a href="${binanceUrl}">${binanceLabel}</a>`,
  ].join('\n');
}

export function createTelegramBot(deps: TelegramBotDeps) {
  const bot = new Bot(deps.token);
  let scanner: MarketScanner | null = null;
  const isLive = Boolean(deps.isLive);
  const modeLabel = isLive ? 'Live' : 'Demo';
  const exchangeLabel = isLive ? 'Binance Futures Live' : 'Binance Futures Demo';

  bot.use(async (ctx, next) => {
    if (!isAdminUpdate(ctx.chat?.id, ctx.from?.id, deps.adminChatId)) {
      return;
    }
    await next();
  });

  const targetChatId = deps.adminChatId;

  async function notifySignal(signal: SignalRecord): Promise<void> {
    const settings = deps.db.getSettings();
    const text = formatSignalMessage(signal, settings.riskPct, settings.rrRatio, isLive);

    if (settings.autoTrade) {
      await bot.api.sendMessage(targetChatId, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      const res = await deps.executor.executeSignal(signal.id);
      if (res.ok && res.trade) {
        const warn = res.warning ? `\n⚠️ <b>Warning:</b> ${escapeHtml(res.warning)}` : '';
        await bot.api.sendMessage(
          targetChatId,
          `✅ <b>Auto-Executed ${modeLabel} Trade #${res.trade.id}</b>\n${res.trade.symbol} ${res.trade.side} | Qty: <code>${res.trade.quantity}</code> | Risk: <b>$${res.trade.riskUsd.toFixed(2)}</b> (${res.trade.leverage}x)${warn}`,
          { parse_mode: 'HTML' },
        );
      } else {
        const reason = res.error ?? 'Unknown error';
        try {
          await bot.api.sendMessage(
            targetChatId,
            `⏸️ <b>Not Executed (#${signal.id}):</b> ${escapeHtml(reason)}`,
            { parse_mode: 'HTML' },
          );
        } catch {
          await bot.api.sendMessage(targetChatId, `Not Executed (#${signal.id}): ${reason}`);
        }
      }
      return;
    }

    const kb = new InlineKeyboard()
      .text(`✅ Execute ${modeLabel} Trade`, `exec:${signal.id}`)
      .text('❌ Skip', `skip:${signal.id}`);

    await bot.api.sendMessage(
      targetChatId,
      `${text}\n\nℹ️ <i>Auto-Trade is OFF — tap button below to open manually.</i>`,
      {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: kb,
      },
    );
  }

  async function notifyTradeClosed(summary: ClosedTradeSummary): Promise<void> {
    await bot.api.sendMessage(targetChatId, formatClosedTradeMessage(summary), {
      parse_mode: 'HTML',
    });
  }

  async function notifyBreakEvenMoved(symbol: string, side: Side, newSl: number): Promise<void> {
    await bot.api.sendMessage(
      targetChatId,
      `🛡️ <b>Break-Even SL Moved:</b> ${symbol} (${side}) → <code>${formatPrice(newSl)}</code>`,
      { parse_mode: 'HTML' },
    );
  }

  async function notifyPartialTpTaken(
    symbol: string,
    side: Side,
    qtyClosed: number,
    newSl: number,
  ): Promise<void> {
    await bot.api.sendMessage(
      targetChatId,
      `💰 <b>Partial TP Taken:</b> ${symbol} (${side})\nClosed Qty: <code>${qtyClosed}</code> | Runner SL → <code>${formatPrice(newSl)}</code>`,
      { parse_mode: 'HTML' },
    );
  }

  async function notifyTrailingSlMoved(symbol: string, side: Side, newSl: number): Promise<void> {
    await bot.api.sendMessage(
      targetChatId,
      `📈 <b>Trailing SL Updated:</b> ${symbol} (${side}) → <code>${formatPrice(newSl)}</code>`,
      { parse_mode: 'HTML' },
    );
  }

  async function notifyManualWatchExpired(item: ManualWatchItem): Promise<void> {
    await bot.api.sendMessage(
      targetChatId,
      `⏱️ <b>Watch Expired:</b> ${item.symbol} (${item.side}) — no valid setup in 1h, removed from watchlist.`,
      { parse_mode: 'HTML' },
    );
  }

  bot.command(['start', 'help'], async (ctx) => {
    const s = deps.db.getSettings();
    await ctx.reply(
      [
        `🤖 <b>Evo Trading Screener Bot (${exchangeLabel})</b>`,
        '',
        '<b>Screening &amp; Signals:</b>',
        `/watchlist — Top Gainers &amp; Losers (24h Vol &gt; ${formatUsd(s.minVolumeUsd)})`,
        '/wbuy &lt;SYMBOL&gt; — Watch coin for LONG for 1 hour',
        '/wsell &lt;SYMBOL&gt; — Watch coin for SHORT for 1 hour',
        '/scan — Run immediate 15m momentum scan',
        '',
        `<b>${modeLabel} Account:</b>`,
        `/balance — ${exchangeLabel} USDT balance`,
        `/positions — Open ${modeLabel.toLowerCase()} positions (with Close button)`,
        '/history — Recent signals &amp; trades',
        '',
        '<b>Settings:</b>',
        '/status — Current bot configuration',
        '/autotrade on|off — Toggle auto-execution',
        '/scanner on|off — Toggle 15m scheduled scanner',
        '/setrisk &lt;pct&gt; — Risk % per trade (0.25 - 10)',
        '/setrr &lt;ratio&gt; — Take profit R:R ratio (1 - 10)',
        '/setleverage &lt;x&gt; — Futures leverage (1 - 20)',
        '/setmaxpos &lt;n&gt; — Max open positions (1 - 20)',
        '/setdailyloss &lt;pct&gt; — Daily max loss % (0.5 - 20)',
        '/setbe &lt;r&gt; — Break-even SL trigger in R (0 = off)',
        '/setadx &lt;n&gt; — Min ADX filter (0 = off, 10 - 50)',
        '/setminvol &lt;usd&gt; — Min 24h volume in USD (min 1000000)',
        '/preset &lt;growth10x|conservative&gt; — Apply full strategy preset',
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  });

  bot.command('status', async (ctx) => {
    const s = deps.db.getSettings();
    const openTrades = deps.db.getOpenTrades();
    const utcDayStart = new Date().setUTCHours(0, 0, 0, 0);
    const todayNetPnl = deps.db.getDailyNetPnl(utcDayStart);
    const stream = scanner?.getStreamStatus();
    const tickInfo = stream
      ? stream.lastEventAt !== null
        ? `last tick ${formatDuration(Date.now() - stream.lastEventAt)} ago`
        : 'no tick yet'
      : '';
    const streamLine = stream
      ? `Live 15m Stream: <b>${stream.connected ? 'CONNECTED' : 'DISCONNECTED'}</b> (${stream.watchedCount} pairs | ${tickInfo})`
      : 'Live 15m Stream: <b>N/A</b>';
    await ctx.reply(
      [
        '⚙️ <b>Bot Status</b>',
        `Scanner: <b>${s.scannerEnabled ? 'ON' : 'OFF'}</b>`,
        streamLine,
        `Auto-Trade: <b>${s.autoTrade ? 'ON' : 'OFF'}</b>`,
        `Risk / Trade: <b>${s.riskPct}%</b> (${s.dynamicRiskEnabled ? 'Dynamic' : 'Flat'}) | TP: <b>${s.rrRatio}R</b> | Lev: <b>${s.leverage}x</b>`,
        `Max Positions: <b>${s.maxOpenPositions}</b> (Tracked Open: ${openTrades.length}) | Max Notional: <b>${s.maxNotionalEquityMult}x</b>`,
        `Today Net PnL: <b>${todayNetPnl >= 0 ? '+' : ''}$${todayNetPnl.toFixed(2)}</b> | Daily Max Loss: <b>-${s.dailyMaxLossPct}%</b>`,
        `Partial TP: <b>${s.partialTpAtR > 0 ? `${s.partialTpPct}% @ +${s.partialTpAtR}R` : 'OFF'}</b> | Trail: <b>${s.trailingAtrMult > 0 ? `${s.trailingAtrMult}x ATR` : 'OFF'}</b>`,
        `Break-Even: <b>${s.breakEvenAtR > 0 ? `+${s.breakEvenAtR}R` : 'OFF'}</b> | Min SL: <b>${s.minSlPct}%</b>`,
        `Regime Filters: <b>ADX ≥ ${s.minAdx}</b> | BTC 1h: <b>${s.btcRegimeFilter ? 'ON' : 'OFF'}</b>`,
        `Peak Equity: <b>$${s.peakEquityUsd.toFixed(2)}</b> | Min Vol: <b>${formatUsd(s.minVolumeUsd)}</b> | 24h Band: <b>${s.min24hChangePct}%-${s.max24hChangePct}%</b>`,
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  });

  bot.command('watchlist', async (ctx) => {
    const latest = deps.db.getLatestWatchlist();
    const manualWatches = deps.db.getActiveManualWatches();
    if (latest.length === 0 && manualWatches.length === 0) {
      await ctx.reply('Watchlist is empty. Run /scan first.');
      return;
    }
    const { minVolumeUsd } = deps.db.getSettings();
    const gainers = latest.filter((i) => i.side === 'LONG');
    const losers = latest.filter((i) => i.side === 'SHORT');
    await ctx.reply(formatWatchlistMessage(gainers, losers, minVolumeUsd, manualWatches), {
      parse_mode: 'HTML',
    });
  });

  async function handleManualWatchCommand(ctx: { match: string; reply: (text: string, opts?: { parse_mode: 'HTML' }) => Promise<unknown> }, side: Side) {
    if (!scanner) {
      await ctx.reply('Scanner is not initialized.');
      return;
    }
    const raw = ctx.match.trim();
    if (!raw) {
      await ctx.reply(`Usage: /${side === 'LONG' ? 'wbuy' : 'wsell'} &lt;SYMBOL&gt; (e.g. SOLUSDT)`, {
        parse_mode: 'HTML',
      });
      return;
    }
    try {
      const item = await scanner.addManualWatch(raw, side, 3_600_000);
      const badge = side === 'LONG' ? '🟢 LONG' : '🔴 SHORT';
      await ctx.reply(
        `👁️ <b>Manual Watch Added (1h):</b> <b>${item.symbol}</b> (${badge})\nStreaming 15m live — will auto-remove after 1h if no valid setup.`,
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ ${escapeHtml(msg)}`, { parse_mode: 'HTML' });
    }
  }

  bot.command('wbuy', async (ctx) => handleManualWatchCommand(ctx, 'LONG'));
  bot.command('wsell', async (ctx) => handleManualWatchCommand(ctx, 'SHORT'));

  bot.command('scan', async (ctx) => {
    if (!scanner) {
      await ctx.reply('Scanner is not initialized.');
      return;
    }
    await ctx.reply('🔍 Running 15m Futures scan...');
    try {
      const summary = await scanner.runScanCycle();
      const stream = scanner.getStreamStatus();
      const { minVolumeUsd } = deps.db.getSettings();
      const manualWatches = deps.db.getActiveManualWatches();
      await ctx.reply(
        `${formatWatchlistMessage(summary.gainers, summary.losers, minVolumeUsd, manualWatches)}\n\n✅ Evaluated <b>${summary.evaluatedSymbols}</b> pairs | New signals: <b>${summary.newSignals.length}</b> | Errors: <b>${summary.errors}</b>\n📡 Streaming <b>${stream.watchedCount}</b> pairs live on 15m WebSocket`,
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ Scan failed: ${msg}`);
    }
  });

  bot.command('balance', async (ctx) => {
    try {
      const bal = await deps.binance.getUsdtBalance();
      await ctx.reply(
        [
          `💰 <b>${exchangeLabel} Balance</b>`,
          `Wallet Balance: <b>$${bal.balance.toFixed(2)} USDT</b>`,
          `Available: <b>$${bal.availableBalance.toFixed(2)} USDT</b>`,
          `Unrealized PnL: <b>$${bal.crossUnPnl.toFixed(2)} USDT</b>`,
        ].join('\n'),
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ Failed to fetch balance: ${msg}`);
    }
  });

  bot.command('positions', async (ctx) => {
    try {
      const positions = await deps.binance.getOpenPositions();
      if (positions.length === 0) {
        await ctx.reply(`No open positions on ${exchangeLabel}.`);
        return;
      }

      const openTrades = deps.db.getOpenTrades();
      const now = Date.now();
      const kb = new InlineKeyboard();
      const lines = [`📈 <b>Open ${modeLabel} Positions</b>\n`];
      for (const p of positions) {
        const side = p.positionAmt > 0 ? 'LONG' : 'SHORT';
        const pnlSign = p.unRealizedProfit >= 0 ? '+' : '';
        const matchedTrade = openTrades.find((t) => t.symbol === p.symbol);
        const startTs = matchedTrade?.openedAt ?? (p.updateTime > 0 ? p.updateTime : now);
        const running = formatDuration(now - startTs);
        lines.push(
          `• <b>${p.symbol}</b> (${side} ${p.leverage}x) | Running: <b>${running}</b>\n  Qty: <code>${Math.abs(p.positionAmt)}</code> | Entry: <code>${formatPrice(p.entryPrice)}</code> | Mark: <code>${formatPrice(p.markPrice)}</code>\n  uPnL: <b>${pnlSign}$${p.unRealizedProfit.toFixed(2)}</b>`,
        );
        kb.text(`Close ${p.symbol}`, `close:${p.symbol}`).row();
      }

      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ Failed to fetch positions: ${msg}`);
    }
  });

  bot.command('history', async (ctx) => {
    const signals = deps.db.getRecentSignals(5);
    const trades = deps.db.getRecentTrades(5);

    const uniqueSymbols = [...new Set([...signals.map((s) => s.symbol), ...trades.map((t) => t.symbol)])];
    const klinesMap = new Map<string, Candle[]>();
    if (uniqueSymbols.length > 0) {
      const fetched = await Promise.allSettled(
        uniqueSymbols.map(async (sym) => ({
          sym,
          candles: await deps.binance.getKlines(sym, '15m', 4),
        })),
      );
      for (const res of fetched) {
        if (res.status === 'fulfilled') {
          klinesMap.set(res.value.sym, res.value.candles);
        }
      }
    }

    const fmtPct = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

    const lines: string[] = ['📜 <b>Recent Signals</b>'];
    if (signals.length === 0) {
      lines.push('  <i>None</i>');
    } else {
      for (const s of signals) {
        const range = summarize1hRange(klinesMap.get(s.symbol) ?? [], s.entryPrice);
        const rangeLine = range
          ? `\n  1h H/L: <code>${formatPrice(range.high)}</code> / <code>${formatPrice(range.low)}</code> (${fmtPct(range.highPct)} / ${fmtPct(range.lowPct)}) | 1h Move: <b>${fmtPct(range.changePct)}</b>`
          : '';
        lines.push(
          `• #${s.id} <b>${s.symbol}</b> ${s.side} (${s.pattern.replace('_', ' ')}) — <b>${s.status}</b>\n  Entry: <code>${formatPrice(s.entryPrice)}</code> | SL: <code>${formatPrice(s.stopLoss)}</code> | TP: <code>${formatPrice(s.takeProfit)}</code> | Vol: ${s.volumeRatio.toFixed(2)}x${rangeLine}`,
        );
      }
    }

    lines.push(`\n📜 <b>Recent ${modeLabel} Trades</b>`);
    if (trades.length === 0) {
      lines.push('  <i>None</i>');
    } else {
      const now = Date.now();
      for (const t of trades) {
        const endTs = t.closedAt ?? now;
        const dur = formatDuration(endTs - t.openedAt);
        const closeStr = t.closePrice !== null ? formatPrice(t.closePrice) : '-';
        const feeStr = t.feeUsd !== null ? `$${t.feeUsd.toFixed(4)}` : '-';
        const pnlStr =
          t.pnlUsd !== null ? `${t.pnlUsd >= 0 ? '+' : ''}$${t.pnlUsd.toFixed(2)}` : '-';
        const range = summarize1hRange(klinesMap.get(t.symbol) ?? [], t.entryPrice);
        const rangeLine = range
          ? `\n  1h H/L: <code>${formatPrice(range.high)}</code> / <code>${formatPrice(range.low)}</code> (${fmtPct(range.highPct)} / ${fmtPct(range.lowPct)}) | 1h Move: <b>${fmtPct(range.changePct)}</b>`
          : '';
        lines.push(
          `• #${t.id} <b>${t.symbol}</b> ${t.side} (${t.leverage}x) — <b>${t.status}</b> (${dur})\n  Qty: <code>${t.quantity}</code> | Open: <code>${formatPrice(t.entryPrice)}</code> | Close: <code>${closeStr}</code>\n  PnL: <b>${pnlStr}</b> | Fee: <b>${feeStr}</b>${rangeLine}`,
        );
      }
    }

    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  });

  bot.command('autotrade', async (ctx) => {
    const arg = ctx.match.trim().toLowerCase();
    if (arg !== 'on' && arg !== 'off') {
      await ctx.reply('Usage: /autotrade on|off');
      return;
    }
    deps.db.setSetting('auto_trade', String(arg === 'on'));
    await ctx.reply(`Auto-Trade is now <b>${arg.toUpperCase()}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('scanner', async (ctx) => {
    const arg = ctx.match.trim().toLowerCase();
    if (arg !== 'on' && arg !== 'off') {
      await ctx.reply('Usage: /scanner on|off');
      return;
    }
    deps.db.setSetting('scanner_enabled', String(arg === 'on'));
    await ctx.reply(`15m Scanner is now <b>${arg.toUpperCase()}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setrisk', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || val < 0.25 || val > 10) {
      await ctx.reply('Usage: /setrisk <pct> (must be between 0.25 and 10)');
      return;
    }
    deps.db.setSetting('risk_pct', String(val));
    await ctx.reply(`Risk per trade updated to <b>${val}%</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setrr', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || val < 1 || val > 10) {
      await ctx.reply('Usage: /setrr <ratio> (must be between 1 and 10)');
      return;
    }
    deps.db.setSetting('rr_ratio', String(val));
    await ctx.reply(`Take Profit R:R updated to <b>${val}R</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setleverage', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isInteger(val) || val < 1 || val > 20) {
      await ctx.reply('Usage: /setleverage <x> (integer between 1 and 20)');
      return;
    }
    deps.db.setSetting('leverage', String(val));
    await ctx.reply(`Leverage updated to <b>${val}x</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setmaxpos', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isInteger(val) || val < 1 || val > 20) {
      await ctx.reply('Usage: /setmaxpos <n> (integer between 1 and 20)');
      return;
    }
    deps.db.setSetting('max_open_positions', String(val));
    await ctx.reply(`Max open positions updated to <b>${val}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setdailyloss', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || val < 0.5 || val > 20) {
      await ctx.reply('Usage: /setdailyloss <pct> (must be between 0.5 and 20)');
      return;
    }
    deps.db.setSetting('daily_max_loss_pct', String(val));
    await ctx.reply(`Daily max loss limit updated to <b>-${val}%</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('setbe', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || (val !== 0 && (val < 0.5 || val > 5))) {
      await ctx.reply('Usage: /setbe <r> (0 to disable, or between 0.5 and 5)');
      return;
    }
    deps.db.setSetting('break_even_at_r', String(val));
    await ctx.reply(
      val === 0 ? 'Auto Break-Even is now <b>OFF</b>.' : `Auto Break-Even updated to <b>+${val}R</b>.`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('setadx', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || (val !== 0 && (val < 10 || val > 50))) {
      await ctx.reply('Usage: /setadx <n> (0 to disable, or between 10 and 50)');
      return;
    }
    deps.db.setSetting('min_adx', String(val));
    await ctx.reply(
      val === 0 ? 'ADX trend filter is now <b>OFF</b>.' : `Min ADX filter updated to <b>${val}</b>.`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('setminvol', async (ctx) => {
    const val = Number(ctx.match.trim());
    if (!Number.isFinite(val) || val < 1_000_000 || val > 5_000_000_000) {
      await ctx.reply('Usage: /setminvol <usd> (must be between 1000000 and 5000000000)');
      return;
    }
    deps.db.setSetting('min_volume_usd', String(val));
    await ctx.reply(`Min 24h volume updated to <b>${formatUsd(val)}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('preset', async (ctx) => {
    const arg = ctx.match.trim().toLowerCase();
    if (arg !== 'growth10x' && arg !== 'conservative') {
      await ctx.reply('Usage: /preset growth10x | conservative');
      return;
    }
    if (arg === 'growth10x') {
      deps.db.setSetting('risk_pct', '2');
      deps.db.setSetting('rr_ratio', '6');
      deps.db.setSetting('leverage', '8');
      deps.db.setSetting('max_open_positions', '4');
      deps.db.setSetting('daily_max_loss_pct', '6');
      deps.db.setSetting('break_even_at_r', '1.5');
      deps.db.setSetting('partial_tp_at_r', '2');
      deps.db.setSetting('partial_tp_pct', '50');
      deps.db.setSetting('trailing_atr_mult', '2');
      deps.db.setSetting('max_notional_equity_mult', '5');
      deps.db.setSetting('min_adx', '20');
      deps.db.setSetting('btc_regime_filter', 'true');
      deps.db.setSetting('dynamic_risk_enabled', 'true');
      await ctx.reply(
        '🚀 <b>Preset Applied: GROWTH 10X ($5k → $50k)</b>\nRisk: 2% Dynamic | Partial TP: 50% @ +2R | Runner: 6R / 2x ATR Trail | ADX ≥ 20 | BTC Regime: ON',
        { parse_mode: 'HTML' },
      );
      return;
    }

    deps.db.setSetting('risk_pct', '1');
    deps.db.setSetting('rr_ratio', '2');
    deps.db.setSetting('leverage', '5');
    deps.db.setSetting('max_open_positions', '3');
    deps.db.setSetting('daily_max_loss_pct', '3');
    deps.db.setSetting('break_even_at_r', '1');
    deps.db.setSetting('partial_tp_at_r', '0');
    deps.db.setSetting('partial_tp_pct', '0');
    deps.db.setSetting('trailing_atr_mult', '0');
    deps.db.setSetting('max_notional_equity_mult', '2');
    deps.db.setSetting('min_adx', '0');
    deps.db.setSetting('btc_regime_filter', 'false');
    deps.db.setSetting('dynamic_risk_enabled', 'false');
    await ctx.reply(
      '🛡️ <b>Preset Applied: CONSERVATIVE</b>\nRisk: 1% Flat | Fixed TP: 2R | BE: +1R | Trailing &amp; Regime Filters: OFF',
      { parse_mode: 'HTML' },
    );
  });

  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;

    if (data.startsWith('exec:')) {
      const signalId = Number(data.slice(5));
      await ctx.answerCallbackQuery({ text: `Executing signal #${signalId}...` });
      const res = await deps.executor.executeSignal(signalId);
      if (res.ok && res.trade) {
        const warn = res.warning ? `\n⚠️ ${escapeHtml(res.warning)}` : '';
        await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        await ctx.reply(
          `✅ <b>Executed ${modeLabel} Trade #${res.trade.id}</b>\n${res.trade.symbol} ${res.trade.side} | Qty: <code>${res.trade.quantity}</code> | Entry: <code>${formatPrice(res.trade.entryPrice)}</code> | SL: <code>${formatPrice(res.trade.stopLoss)}</code> | TP: <code>${formatPrice(res.trade.takeProfit)}</code> | Risk: <b>$${res.trade.riskUsd.toFixed(2)}</b>${warn}`,
          { parse_mode: 'HTML' },
        );
      } else {
        await ctx.reply(
          `⏸️ <b>Not Executed (#${signalId}):</b> ${escapeHtml(res.error ?? 'Unknown error')}`,
          { parse_mode: 'HTML' },
        );
      }
      return;
    }

    if (data.startsWith('skip:')) {
      const signalId = Number(data.slice(5));
      deps.db.updateSignalStatus(signalId, 'SKIPPED');
      await ctx.answerCallbackQuery({ text: `Signal #${signalId} skipped.` });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined });
      return;
    }

    if (data.startsWith('close:')) {
      const symbol = data.slice(6);
      await ctx.answerCallbackQuery({ text: `Closing ${symbol}...` });
      try {
        const [positions, filters] = await Promise.all([
          deps.binance.getOpenPositions(),
          deps.binance.getDemoExchangeInfo(),
        ]);
        const pos = positions.find((p) => p.symbol === symbol);
        if (!pos) {
          await ctx.reply(`Position ${symbol} is already closed.`);
          return;
        }
        const stepSize = filters.get(symbol)?.stepSize ?? 0.001;
        const closeOrder = await deps.binance.closePositionMarket(symbol, pos.positionAmt, String(stepSize));
        const closedAt = Date.now();
        const side = pos.positionAmt > 0 ? 'LONG' : 'SHORT';
        const openTrade = deps.db.getOpenTrades().find((t) => t.symbol === symbol);
        const startTs = openTrade ? openTrade.openedAt - 5_000 : closedAt - 3_600_000;

        let userTrades: UserTrade[] = [];
        try {
          userTrades = await deps.binance.getUserTrades(symbol, startTs, 50);
        } catch {
          // Ignore if userTrades lookup fails
        }

        const summary = summarizeClosedUserTrades(
          userTrades,
          side,
          openTrade?.entryPrice ?? pos.entryPrice,
          Math.abs(pos.positionAmt),
          Math.max(0, closedAt - (openTrade?.openedAt ?? (pos.updateTime > 0 ? pos.updateTime : closedAt))),
          symbol,
        );

        if (summary.closePrice === null && Number(closeOrder.avgPrice) > 0) {
          summary.closePrice = Number(closeOrder.avgPrice);
        }

        if (openTrade) {
          deps.db.closeTrade(openTrade.id, summary.pnlUsd, closedAt, summary.closePrice, summary.feeUsd);
        }

        await ctx.reply(formatClosedTradeMessage(summary), { parse_mode: 'HTML' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ Failed to close ${symbol}: ${msg}`);
      }
    }
  });

  async function registerAdminCommands(): Promise<void> {
    await bot.api.deleteMyCommands();
    await bot.api.setMyCommands([...ADMIN_BOT_COMMANDS], {
      scope: { type: 'chat', chat_id: deps.adminChatId },
    });
  }

  return {
    bot,
    notifySignal,
    notifyTradeClosed,
    notifyBreakEvenMoved,
    notifyPartialTpTaken,
    notifyTrailingSlMoved,
    notifyManualWatchExpired,
    registerAdminCommands,
    attachScanner(s: MarketScanner) {
      scanner = s;
    },
  };
}
