import fs from 'fs';
import os from 'os';
import path from 'path';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('local server uploads (replaces GCS)', () => {
  let dir: string;
  const env = { ...process.env };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-files-'));
    process.env.PDF_STORAGE_DIR = dir;
    process.env.PUBLIC_BASE_URL = 'https://docmindsjmrh.imapps.in';
    jest.resetModules();
  });
  afterEach(() => {
    process.env = { ...env };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('saves under the folder with a random name and returns a full https link', () => {
    const { saveUploadToServer } = require('../local-file-store');
    const a = saveUploadToServer(PNG, 'mlc/12/photos', '../../evil name.html', 'image/png');
    const b = saveUploadToServer(PNG, 'mlc/12/photos', '../../evil name.html', 'image/png');
    expect(a.url).toMatch(/^https:\/\/docmindsjmrh\.imapps\.in\/files\/mlc\/12\/photos\/[0-9a-f]{24}-evil_name\.png$/);
    expect(a.url).not.toBe(b.url);
    expect(fs.existsSync(a.filePath)).toBe(true);
    expect(path.resolve(a.filePath).startsWith(path.resolve(dir))).toBe(true);
  });

  it('falls back to the request host when PUBLIC_BASE_URL is unset', () => {
    delete process.env.PUBLIC_BASE_URL;
    const { saveUploadToServer } = require('../local-file-store');
    const r = saveUploadToServer(PNG, 'uploads', 'x.png', 'image/png', { protocol: 'https', get: () => 'docmindsjmrh.imapps.in' });
    expect(r.url.startsWith('https://docmindsjmrh.imapps.in/files/uploads/')).toBe(true);
  });

  it('website cleanup deletes only old files in uploads/, never other folders', async () => {
    process.env.UPLOAD_RETENTION_DAYS = '60';
    const old = Date.now() / 1000 - 61 * 86400;
    const mk = (rel: string, mtime?: number) => {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
      if (mtime) fs.utimesSync(p, mtime, mtime);
      return p;
    };
    const oldUpload = mk('uploads/old.png', old);
    const newUpload = mk('uploads/new.png');
    const oldMlc = mk('mlc/1/photos/old.png', old);
    const { deleteOldFiles } = require('../../api/upload/upload.controller');
    await deleteOldFiles();
    expect(fs.existsSync(oldUpload)).toBe(false);
    expect(fs.existsSync(newUpload)).toBe(true);
    expect(fs.existsSync(oldMlc)).toBe(true);
  });
});
