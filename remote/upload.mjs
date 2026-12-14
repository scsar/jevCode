// Pushes the plan-review snapshot to the private Blob store, only when it changed and at most
// maxPerDay times per UTC day: Hobby allows 2,000 advanced ops a month, and going over blocks the store for 30 days.
// 50 not 60: put may retry internally and each retry likely counts as an op.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSnapshot } from './snapshot.mjs';

function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

export async function upload({ plansDir, statePath, token, put, now = new Date(), maxPerDay = 50 }) {
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN is missing');
  const body = JSON.stringify(buildSnapshot(plansDir));
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const state = readState(statePath);
  if (state.hash === hash) return { status: 'unchanged' };
  const day = now.toISOString().slice(0, 10);
  const count = state.day === day && Number.isFinite(state.count) ? state.count : 0;
  if (count >= maxPerDay) return { status: 'capped' };
  await put('snapshot.json', body, {
    access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', token,
  });
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ hash, day, count: count + 1 }), 'utf8');
  return { status: 'uploaded' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.join(process.env.JEVCODE_HOME || path.join(process.env.LOCALAPPDATA, 'JevCode'), 'a0');
  try {
    const { put } = await import('@vercel/blob');
    const { status } = await upload({
      plansDir: path.join(root, 'plans'),
      statePath: path.join(root, 'remote-upload.json'),
      token: process.env.BLOB_READ_WRITE_TOKEN,
      put,
    });
    console.log(status);
  } catch (err) {
    console.error(`upload failed: ${err.message}`);
    process.exit(1);
  }
}
