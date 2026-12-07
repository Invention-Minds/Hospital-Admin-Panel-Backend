import prisma from '../../service/prisma-client';
import { Request, Response } from 'express';
import formidable from "formidable";
const fs = require("fs");
const path = require("path");
import { loadTv } from '../appointments/appointment.controller';
import { saveFileToStorage } from '../../service/local-file-store';
import { allowedType, randomObjectName, SniffedType } from '../../service/upload-safety';

// --- DEPRECATED: external FTP upload (replaced by local-file-store) ---------
// Kept for reference. Files now live on the API server under PDF_STORAGE_DIR
// and are served via /files. Hardcoded FTP creds removed for security.
// import { Client } from "basic-ftp";
// const FTP_CONFIG = {
//     host: "srv680.main-hosting.eu",  // Your FTP hostname
//     user: "u948610439",       // Your FTP username
//     password: "<moved to rotation — was hardcoded>",
//     secure: false                    // Set to true if using FTPS
// };
// ---------------------------------------------------------------------------


export const getLatestAds = async (req: Request, res: Response) => {
    try {
        const textAd = await prisma.advertisement.findFirst({
            where: { type: "text" },
            orderBy: { uploadedAt: "desc" },
        });

        const mediaAd = await prisma.advertisement.findFirst({
            where: { OR: [{ type: "image" }, { type: "video" }] },
            orderBy: { uploadedAt: "desc" },
        });

        res.json({ textAd, mediaAd });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};
export const getAllAds = async (req: Request, res: Response) => {
    try {
        // ✅ Fetch all ads from DB
        const ads = await prisma.advertisement.findMany({
            orderBy: { uploadedAt: "desc" },
            include: {
              AdvertisementMedia: true,
              channels: {
                select: { id: true, name: true, channelId: true } // pick what you need
              }
            }
          });
          

        // ✅ Categorize ads
        const textAd = ads.find((ad: any) => ad.type === "text");
        const imageAd = ads.find((ad: any) => ad.type === "image");
        const videoAd = ads.find((ad: any) => ad.type === "video");

        // ✅ Check which ads are active
        const activeAd = ads.find((ad: any) => ad.isActive === true);

        res.json({
            ads// ✅ Currently enabled ad
        });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};

export const getAllAdsByChannel = async (req: Request, res: Response) => {
    try {
      const channelId = req.query.channelId ? Number(req.query.channelId) : null;
  
      const ads = await prisma.advertisement.findMany({
        where: channelId
          ? {
              OR: [
                { channels: { some: { id: channelId } } }, // ads linked to this channel
                { channels: { none: {} } } // global ads (no channel assigned)
              ]
            }
          : {}, // if no channelId → return all ads
        orderBy: { uploadedAt: "desc" },
        include: {
          AdvertisementMedia: true,
          channels: true, // include assigned channels
        },
      });
  
      res.json({ ads });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  };
  


// ✅ Insert or Update Text Advertisement
export const uploadTextAd = async (req: Request, res: Response) => {
    try {
        const { content, channelId } = req.body;
        if (!content) return res.status(400).json({ error: "Text content is required" });

        // Check if a text ad already exists
        const existingAd = await prisma.advertisement.findFirst({
            where: { type: "text" },
        });
        let message;
        let updatedAd;
        // if (existingAd) {
        //     // Update existing text ad
        //     const updatedAd = await prisma.advertisement.update({
        //         where: { id: existingAd.id },
        //         data: { content },
        //     });

        //     message = "Text ad updated successfully";
        // } else {
        //     // Create new text ad
        //     const newAd = await prisma.advertisement.create({
        //         data: { type: "text", content },
        //     });

        //     message = "Text ad added successfully";
        // }
        const newAd = await prisma.advertisement.create({
            data: {
                type: "text",
                content,
                isActive: true,
            },
        });
        loadTv('text');
        res.json({ message, newAd });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};
const TEMP_FOLDER = path.join(__dirname, "../../temp");
if (!fs.existsSync(TEMP_FOLDER)) {
    fs.mkdirSync(TEMP_FOLDER, { recursive: true });
}
// ✅ Insert or Update Media Advertisement (Image/Video)
export const uploadMediaAd = async (req: any, res: any) => {
    try {
        const form = formidable({
            uploadDir: TEMP_FOLDER,
            keepExtensions: true,
            multiples: true,
        });

        form.parse(req, async (err, fields, files) => {
            if (err) {
                console.error("Formidable Parse Error:", err);
                return res.status(500).json({ error: err.message });
            }

            const type = fields.type?.[0]; // Get first value as string
            const channelIds = fields.channelIds ? fields.channelIds.map((id: string) => Number(id)) : [];
            if (!type || (type !== "image" && type !== "video")) {
                return res.status(400).json({ error: "Invalid type (must be 'image' or 'video')" });
            }

            if (!files.file || files.file.length === 0) {
                return res.status(400).json({ error: "No file uploaded" });
            }

            const uploadedFiles = Array.isArray(files.file) ? files.file : [files.file];

            // Type from each file's bytes, never the client's filename — /files
            // is public, so an .html/.svg/.js upload would be served from our
            // domain. Reject the whole batch if any file is not an image/video.
            const allowed: SniffedType[] = type === "image"
                ? ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
                : ['video/mp4', 'video/webm'];
            const typed: { path: string; type: SniffedType; name: string | null }[] = [];
            for (const f of uploadedFiles) {
                const head = Buffer.alloc(16);
                const fd = fs.openSync(f.filepath, 'r');
                try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
                const t = allowedType(head, allowed);
                if (!t) {
                    for (const g of uploadedFiles) fs.promises.unlink(g.filepath).catch(() => {});
                    return res.status(400).json({ error: `Unsupported file type for a ${type} ad` });
                }
                typed.push({ path: f.filepath, type: t, name: f.originalFilename });
            }

            const uploadedUrls: string[] = [];
            for (const file of typed) {
                const tempFilePath = file.path;
                const fileName = randomObjectName('', file.name, file.type);

                // --- DEPRECATED FTP upload (kept for reference) ---
                // const remoteFilePath = `/public_html/docminds/ads_image/${fileName}`;
                // await uploadToFTP(tempFilePath, remoteFilePath);
                // uploadedUrls.push(`https://docminds.inventionminds.com/ads_image/${fileName}`);
                // fs.unlinkSync(tempFilePath); // Clean up temp file

                // Store on the API server; serve via /files (saveFileToStorage
                // copies the temp file then removes it).
                const stored = saveFileToStorage(tempFilePath, 'ads_image', fileName);
                uploadedUrls.push(stored.relativeUrl);
            }

            // ✅ Check if an ad of this type exists
            const existingAd = await prisma.advertisement.findFirst({
                where: { type },
            });
            console.log(existingAd)

            let ad: any;
            let message;

            // if (existingAd) {
            //     // ✅ Update existing ad
            //     ad = await prisma.advertisement.update({
            //         where: { id: existingAd.id },
            //         data: { content: uploadedUrls[0], type, isActive: true }, // Use first URL as content
            //     });

            //     const mediaData = uploadedUrls.map(url => ({
            //         advertisementId: existingAd.id,
            //         url,
            //         isActive: true
            //     }));
            //     await prisma.advertisementMedia.createMany({
            //         data: mediaData
            //     });
            //     message = "Image ad updated successfully";
            // } else {
            // ✅ Create new ad
            if (channelIds.length === 0) {
                ad = await prisma.advertisement.create({
                    data: { 
                      type, 
                      content: uploadedUrls[0], 
                      isActive: true,
                      channels: { connect: [] } // ✅ no channels → global ad
                    },
                  });
                const mediaData = uploadedUrls.map(url => ({
                    advertisementId: ad.id,
                    url,
                    isActive: true
                }));
                await prisma.advertisementMedia.createMany({
                    data: mediaData
                });
                message = "Image ad updated successfully";
            }
            else {

                ad = await prisma.advertisement.create({
                    data: {
                        type,
                        content: uploadedUrls[0],
                        isActive: true,
                        channels: {
                            connect: channelIds.length
                                ? channelIds.map((id: number) => ({ id }))
                                : [] // global ad if no channelIds
                        }
                    }
                });

                const mediaData = uploadedUrls.map(url => ({
                    advertisementId: ad.id,
                    url,
                    isActive: true
                }));
                await prisma.advertisementMedia.createMany({
                    data: mediaData
                });
                message = "Image ad updated successfully";
            }

            loadTv('image')
            // ✅ Delete temp file after upload
            // fs.unlinkSync(tempFilePath);
            res.json({ message, ad })
        });
    } catch (error) {
        console.error("Upload Error:", error);
        res.status(500).json({ error: (error as Error).message });
    }
};

// --- DEPRECATED: replaced by saveFileToStorage (local-file-store). Kept for
// reference / rollback. Re-enable the basic-ftp import + FTP_CONFIG above to use.
// async function uploadToFTP(localFilePath: string, remoteFileName: string): Promise<any> {
//     const client = new Client();
//     client.ftp.verbose = true;
//
//     try {
//         await client.access(FTP_CONFIG);
//         console.log("Connected to FTP Server!");
//         await client.ensureDir("/docminds/ads_image");
//         await client.uploadFrom(localFilePath, remoteFileName);
//         console.log(`Uploaded: ${remoteFileName}`);
//         await client.close();
//     } catch (error) {
//         console.error("FTP Upload Error:", error);
//         throw new Error("FTP upload failed");
//     }
// }


export const updateAdStatus = async (req: Request, res: Response) => {
    try {
        const { type, isActive } = req.body;
        await prisma.advertisement.updateMany({ where: { type }, data: { isActive } });
        loadTv(type);
        res.json({ message: `Ad ${isActive ? "enabled" : "disabled"} successfully.` });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};


export const toggleMediaStatus = async (req: Request, res: Response) => {
    try {
        const mediaId = Number(req.params.id);
        const { isActive } = req.body;

        if (typeof isActive !== 'boolean') {
            return res.status(400).json({ error: "isActive must be boolean" });
        }

        const updatedMedia = await prisma.advertisementMedia.update({
            where: { id: mediaId },
            data: { isActive }
        });

        res.json({
            message: `Media ${isActive ? "activated" : "deactivated"} successfully`,
            updatedMedia
        });
    } catch (error) {
        console.error("Toggle Media Status Error:", error);
        res.status(500).json({ error: (error as Error).message });
    }
};
export const deleteMedia = async (req: Request, res: Response) => {
    try {
        const id = Number(req.params.id);
        await prisma.advertisementMedia.delete({ where: { id } });
        loadTv('image');
        res.json({ message: "Media deleted" });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};

export const toggleImageMediaStatus = async (req: Request, res: Response) => {
    try {
        const mediaId = Number(req.params.id);
        const { isActive } = req.body;

        if (typeof isActive !== 'boolean') {
            res.status(400).json({ error: "isActive must be boolean" });
            return;
        }

        const updatedMedia = await prisma.advertisementMedia.update({
            where: { id: mediaId },
            data: { isActive }
        });

        res.json({
            message: `Media ${isActive ? "activated" : "deactivated"} successfully`,
            updatedMedia
        });
    } catch (error) {
        res.status(500).json({ error: (error as Error).message });
    }
};
export const updateAdChannels = async (req: Request, res: Response) => {
    try {
      const { advertisementId, channelIds } = req.body;
  
      if (!advertisementId) {
         res.status(400).json({ error: "Advertisement ID is required" });
         return;
      }
  
      // Clear old relations and connect new ones
      const updatedAd = await prisma.advertisement.update({
        where: { id: Number(advertisementId) },
        data: {
          channels: {
            set: [], // remove old channels
            connect: channelIds?.map((id: number) => ({ id })) || [] // add new channels
          }
        },
        include: { channels: true }
      });
  
      res.json({ message: "Channels updated successfully", updatedAd });
    } catch (error) {
      console.error("Error updating ad channels:", error);
      res.status(500).json({ error: (error as Error).message });
    }
  };
  