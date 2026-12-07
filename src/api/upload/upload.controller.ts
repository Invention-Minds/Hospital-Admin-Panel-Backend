import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { allowedType, DOCUMENT_TYPES } from '../../service/upload-safety';
import { saveUploadToServer } from '../../service/local-file-store';

// Public uploads (Rashtrotthana website chatbot) are stored on this server
// under PDF_STORAGE_DIR/uploads/ — they used to go to the shared GCS bucket.
// Only this folder is ever cleaned up.
export const PUBLIC_UPLOAD_SUBDIR = 'uploads';
const STORAGE_DIR = process.env.PDF_STORAGE_DIR || '/var/www/docminds/pdfs';
// How long website uploads are kept. Default 60 days (was 7).
const RETENTION_DAYS = Number(process.env.UPLOAD_RETENTION_DAYS) > 0 ? Number(process.env.UPLOAD_RETENTION_DAYS) : 60;

// Function to upload an image (website chatbot)
export const uploadImage = async (req: Request, res: Response): Promise<void> => {
  if (!req.file) {
    res.status(400).send('No file uploaded.');
    return;
  }

  // Type from the bytes, not the client's name/Content-Type.
  const type = allowedType(req.file.buffer, DOCUMENT_TYPES);
  if (!type) {
    res.status(400).send('Only images (JPEG/PNG/WebP/HEIC) or PDF files are allowed.');
    return;
  }

  try {
    // Random server-chosen name; full https link because the caller is an
    // external website.
    const stored = saveUploadToServer(req.file.buffer, PUBLIC_UPLOAD_SUBDIR, req.file.originalname, type, req);
    res.status(200).send({ publicUrl: stored.url });
  } catch (error) {
    console.error('[upload] save failed:', (error as Error).message);
    res.status(500).send('Upload failed.');
  }
};

// Delete website uploads older than RETENTION_DAYS. Only PDF_STORAGE_DIR/uploads
// is touched — never clinical folders.
export const deleteOldFiles = async (): Promise<void> => {
  const dir = path.join(STORAGE_DIR, PUBLIC_UPLOAD_SUBDIR);
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return; // folder not created yet
  }
  let deleted = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const st = await fs.promises.stat(full);
      if (st.isFile() && st.mtimeMs < cutoff) {
        await fs.promises.unlink(full);
        deleted++;
      }
    } catch (e) {
      console.warn('[upload-cleanup] skip', name, (e as Error).message);
    }
  }
  if (deleted) console.log(`[upload-cleanup] deleted ${deleted} website upload(s) older than ${RETENTION_DAYS} days`);
};
