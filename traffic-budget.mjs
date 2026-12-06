import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

// Reserve outbound bytes before sending them. Outstanding reservations survive
// an interrupted deploy, so a restart cannot reset the service's allowance.
export function installTrafficBudget({data}) {
  const maximum = Number(process.env.STUDIO_TRAFFIC_BYTES || 25_000_000_000);
  if (!Number.isSafeInteger(maximum) || maximum < 65536 || maximum > 25_000_000_000) {
    throw new Error('Invalid Studio traffic allowance');
  }
  const db = new DatabaseSync(join(data, 'traffic.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS traffic(hour INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
  const prune = db.prepare('DELETE FROM traffic WHERE hour < ?');
  const total = db.prepare('SELECT coalesce(sum(bytes),0) AS used FROM traffic');
  const reserve = db.prepare('INSERT INTO traffic VALUES (?,?) ON CONFLICT(hour) DO UPDATE SET bytes=bytes+excluded.bytes');
  let credit = 0;
  let creditHour = -1;
  function charge(bytes) {
    const hour = Math.floor(Date.now() / 3600000);
    if (creditHour !== hour) {
      credit = 0;
      creditHour = hour;
      prune.run(hour - 32 * 24);
    }
    if (bytes > credit) {
      const remaining = maximum - total.get().used;
      const allocation = Math.min(remaining, Math.max(bytes - credit, 524288));
      if (credit + allocation < bytes) return false;
      reserve.run(hour, allocation);
      credit += allocation;
    }
    credit -= bytes;
    return true;
  }
  const length = (chunk, encoding) => typeof chunk === 'string'
    ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8')
    : (chunk?.byteLength || 0);
  const handle = (req, res) => {
    // This includes an allowance for HTTP headers and stream framing.
    if (!charge(4096)) {
      res.destroy();
      return true;
    }
    // Leave room for a clear response before allowing any application writes.
    if (total.get().used - credit >= maximum - 32768) {
      res.writeHead(503, {'Retry-After':'3600', 'Cache-Control':'no-store', 'Content-Type':'text/plain'});
      res.end('Studio has reached its hosting traffic allowance. Saved projects are kept. Please try again later.');
      return true;
    }
    const write = res.write;
    const end = res.end;
    res.write = function(chunk, encoding, callback) {
      if (charge(length(chunk, encoding) + 32)) return write.call(this, chunk, encoding, callback);
      this.destroy();
      return false;
    };
    res.end = function(chunk, encoding, callback) {
      if (charge(length(chunk, encoding) + 32)) return end.call(this, chunk, encoding, callback);
      this.destroy();
      return this;
    };
    return false;
  };
  handle.close = () => db.close();
  return handle;
}
