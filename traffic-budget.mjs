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
  const readerMaximum = Number(process.env.STUDIO_READER_TRAFFIC_BYTES || Math.floor(maximum * 0.4));
  if (!Number.isSafeInteger(readerMaximum) || readerMaximum < 0 || readerMaximum >= maximum) {
    throw new Error('Invalid Studio reader traffic allowance');
  }
  db.exec('CREATE TABLE IF NOT EXISTS reader_traffic(hour INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
  function bucket(table, cap) {
    const prune = db.prepare('DELETE FROM ' + table + ' WHERE hour < ?');
    const total = db.prepare('SELECT coalesce(sum(bytes),0) AS used FROM ' + table);
    const reserve = db.prepare('INSERT INTO ' + table + ' VALUES (?,?) ON CONFLICT(hour) DO UPDATE SET bytes=bytes+excluded.bytes');
    let credit = 0;
    let creditHour = -1;
    return {
      used: () => total.get().used - credit,
      charge(bytes) {
        const hour = Math.floor(Date.now() / 3600000);
        if (creditHour !== hour) {
          credit = 0;
          creditHour = hour;
          prune.run(hour - 32 * 24);
        }
        if (bytes > credit) {
          const remaining = cap - total.get().used;
          const allocation = Math.min(remaining, Math.max(bytes - credit, 524288));
          if (credit + allocation < bytes) return false;
          reserve.run(hour, allocation);
          credit += allocation;
        }
        credit -= bytes;
        return true;
      }
    };
  }
  const traffic = bucket('traffic', maximum);
  const readers = bucket('reader_traffic', readerMaximum);
  const reservations = new WeakMap();
  const length = (chunk, encoding) => typeof chunk === 'string'
    ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8')
    : (chunk?.byteLength || 0);
  const handle = (req, res) => {
    const reader = /^\/studio-readers\/v1\/immutable\/[a-f0-9]{64}\/assets\//.test(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    let reservation;
    if (reader && req.method==='GET') {
      reservation={reserved:false};
      reservations.set(req,reservation);
      if (!readers.charge(4096)) {
        if (!traffic.charge(4096)) { res.destroy(); return true; }
        res.writeHead(429, {'Retry-After':'3600', 'Cache-Control':'no-store', 'Content-Type':'text/plain'});
        res.end('Hosted drawing readers have reached their download allowance. Return to your project or use the downloaded Windows Studio.');
        return true;
      }
    }
    const charge = bytes => (!reservation || reservation.reserved || readers.charge(bytes)) && traffic.charge(bytes);
    // This includes an allowance for HTTP headers and stream framing.
    if (!traffic.charge(4096)) {
      res.destroy();
      return true;
    }
    // Leave room for a clear response before allowing any application writes.
    if (traffic.used() >= maximum - 32768) {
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
  handle.reserveReader = (req, bytes) => {
    const reservation=reservations.get(req);
    if(!reservation)return true;
    if(!Number.isSafeInteger(bytes)||bytes<0)return false;
    reservation.reserved=true;
    return readers.charge(bytes);
  };
  handle.close = () => db.close();
  return handle;
}
