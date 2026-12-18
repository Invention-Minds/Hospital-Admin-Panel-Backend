import fs from 'fs';
import os from 'os';
import path from 'path';

// OPD_SCAN_DIR is read when the module loads: point it at a temp folder first.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'opd-scans-'));
process.env.OPD_SCAN_DIR = ROOT;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const scans = require('../opd-scans') as typeof import('../opd-scans');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('opd-scans storage', () => {
  it('uses OPD_SCAN_DIR', () => {
    expect(scans.OPD_SCAN_DIR).toBe(ROOT);
  });

  it('lists nothing for a visit without pages', () => {
    expect(scans.listScans(999)).toEqual([]);
  });

  it('saves pages in their own folder, oldest first, with unguessable names', () => {
    const now = 1_765_000_000_000;
    const a = scans.saveScan(101, JPEG, 'image/jpeg', 0, now);
    const b = scans.saveScan(101, JPEG, 'image/png', 1, now);
    expect(a.id).toMatch(/^1765000000000-[a-f0-9]{24}\.jpg$/);
    expect(b.id).toMatch(/^1765000000001-[a-f0-9]{24}\.png$/);
    expect(fs.existsSync(path.join(ROOT, '101', a.id))).toBe(true);
    const list = scans.listScans(101);
    expect(list.map((p) => p.id)).toEqual([a.id, b.id]);
    expect(list[0]).toMatchObject({ bytes: JPEG.length, uploadedAt: new Date(now).toISOString() });
    // Another visit sees none of them.
    expect(scans.listScans(102)).toEqual([]);
  });

  it('ignores files that are not pages it wrote', () => {
    fs.writeFileSync(path.join(ROOT, '101', 'notes.txt'), 'x');
    expect(scans.listScans(101).some((p) => p.id === 'notes.txt')).toBe(false);
  });

  it('only resolves exact page names — no paths or traversal', () => {
    const [page] = scans.listScans(101);
    expect(scans.scanFile(101, page.id)).toMatchObject({ contentType: 'image/jpeg' });
    expect(scans.scanFile(101, '../102/' + page.id)).toBeNull();
    expect(scans.scanFile(101, 'notes.txt')).toBeNull();
    expect(scans.scanFile(102, page.id)).toBeNull(); // right name, wrong visit
  });

  it('deletes a page once', () => {
    const [page] = scans.listScans(101);
    expect(scans.deleteScan(101, page.id)).toBe(true);
    expect(scans.deleteScan(101, page.id)).toBe(false);
    expect(scans.listScans(101)).toHaveLength(1);
  });

  it('rejects a bad appointment id', () => {
    expect(() => scans.saveScan(0, JPEG, 'image/jpeg')).toThrow();
    expect(scans.listScans(-1)).toEqual([]);
  });
});
