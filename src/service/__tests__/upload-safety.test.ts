import {
  sniffFileType, allowedType, randomObjectName, safeStem, requireFileTypes, DOCUMENT_TYPES,
} from '../upload-safety';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.7\n...');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4)]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(4)]);

describe('upload-safety', () => {
  it('detects types from bytes', () => {
    expect(sniffFileType(PNG)).toBe('image/png');
    expect(sniffFileType(JPG)).toBe('image/jpeg');
    expect(sniffFileType(PDF)).toBe('application/pdf');
    expect(sniffFileType(MP4)).toBe('video/mp4');
    expect(sniffFileType(HEIC)).toBe('image/heic');
  });

  it('rejects HTML / SVG / empty regardless of what the client claims', () => {
    expect(sniffFileType(HTML)).toBeNull();
    expect(sniffFileType(SVG)).toBeNull();
    expect(sniffFileType(Buffer.alloc(0))).toBeNull();
    expect(allowedType(HTML, DOCUMENT_TYPES)).toBeNull();
  });

  it('enforces the allowlist', () => {
    expect(allowedType(PDF, ['image/png', 'image/jpeg'])).toBeNull();
    expect(allowedType(PNG, ['image/png', 'image/jpeg'])).toBe('image/png');
  });

  it('builds unguessable names whose extension follows the sniffed type', () => {
    const a = randomObjectName('mlc/1/photos', '../../evil.html', 'image/png');
    const b = randomObjectName('mlc/1/photos', '../../evil.html', 'image/png');
    expect(a).toMatch(/^mlc\/1\/photos\/[0-9a-f]{24}-evil\.png$/);
    expect(a).not.toBe(b);
    expect(randomObjectName('', 'x.pdf', 'application/pdf')).toMatch(/^[0-9a-f]{24}-x\.pdf$/);
    expect(safeStem('a b/../..\\c<d>.jpg')).toBe('c_d');
    expect(safeStem('')).toBe('file');
  });

  it('requireFileTypes: 400 on a disallowed file, next() otherwise', () => {
    const mw = requireFileTypes(DOCUMENT_TYPES);
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    const next = jest.fn();
    mw({ file: { buffer: HTML } } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();

    const next2 = jest.fn();
    mw({ files: [{ buffer: PNG }, { buffer: PDF }] } as any, res, next2);
    expect(next2).toHaveBeenCalled();

    const next3 = jest.fn();
    mw({ files: [{ buffer: PNG }, { buffer: SVG }] } as any, { status: jest.fn().mockReturnThis(), json: jest.fn() } as any, next3);
    expect(next3).not.toHaveBeenCalled();

    const next4 = jest.fn();
    mw({} as any, res, next4); // no file — handler decides
    expect(next4).toHaveBeenCalled();
  });
});
