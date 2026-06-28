import * as fs from 'fs';
import * as path from 'path';

/**
 * Append-only journal for the Oracle Cockpit so we build a real, auditable
 * track record of every decision and its outcome (JSONL + CSV + heartbeat),
 * matching the bybit cockpit's conventions.
 */

// Override with ORACLE_JOURNAL_DIR to isolate an experiment's journal + policy.
const dir = process.env.ORACLE_JOURNAL_DIR
    ? path.resolve(process.env.ORACLE_JOURNAL_DIR)
    : path.join(process.cwd(), 'oracle-journal');

const ensureDir = (): void => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

export interface JournalEntry {
    timeIso: string;
    action: 'OPEN' | 'CLOSE' | 'SETTLE' | 'NOTE';
    category?: string;
    question?: string;
    outcome?: string;
    shares?: number;
    price?: number;
    usdt?: number;
    slippagePct?: number;
    pnl?: number;
    cashAfter?: number;
    reason?: string;
}

const CSV_HEADER =
    'time,action,category,question,outcome,shares,price,usdt,slippagePct,pnl,cashAfter,reason\n';

export const appendJournal = (e: JournalEntry): void => {
    ensureDir();
    fs.appendFileSync(path.join(dir, 'trades.jsonl'), JSON.stringify(e) + '\n', 'utf8');

    const csv = path.join(process.cwd(), 'oracle_trades.csv');
    if (!fs.existsSync(csv)) fs.writeFileSync(csv, CSV_HEADER, 'utf8');
    const safe = (s?: string | number): string => String(s ?? '').replace(/[\n,]/g, ' ');
    const round = (n?: number, d = 4): string => (n === undefined ? '' : Number(n).toFixed(d));
    const row = [
        e.timeIso,
        e.action,
        e.category || '',
        safe(e.question),
        safe(e.outcome),
        round(e.shares, 2),
        round(e.price),
        round(e.usdt, 2),
        round(e.slippagePct, 3),
        round(e.pnl, 2),
        round(e.cashAfter, 2),
        safe(e.reason),
    ].join(',');
    fs.appendFileSync(csv, row + '\n', 'utf8');
};

/** One compact line per loop cycle to a daily heartbeat file. */
export const logHeartbeat = (timeIso: string, line: string): void => {
    ensureDir();
    const day = timeIso.slice(0, 10);
    fs.appendFileSync(path.join(dir, `heartbeat-${day}.log`), `[${timeIso}] ${line}\n`, 'utf8');
};

export const journalDir = dir;
