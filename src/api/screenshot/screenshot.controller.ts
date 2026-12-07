import { Request, Response } from 'express';
import * as puppeteer from 'puppeteer';
import axios from 'axios';
import { saveFileToStorage } from '../../service/local-file-store';
import { randomToken } from '../../service/upload-safety';
import { getRecipientPhones } from '../../service/notification-recipients';
import { sendGoBuzzMessage, formatGoBuzzNumber } from '../whatsapp/whatsapp.controller';

import fs from 'fs';
import path from 'path';

// --- DEPRECATED: external FTP upload (replaced by local-file-store) ---------
// Screenshots now live on the API server under PDF_STORAGE_DIR, served via
// /files. WhatsApp fetches the image via the absolute URL (PUBLIC_BASE_URL).
// Hardcoded FTP credentials removed for security.
// import { Client } from "basic-ftp";
// const FTP_CONFIG = {
//     host: "srv680.main-hosting.eu",  // Your FTP hostname
//     user: "u948610439",       // Your FTP username
//     password: "<moved to rotation — was hardcoded>",
//     secure: false                    // Set to true if using FTPS
// };
// ---------------------------------------------------------------------------

class ScreenshotController {
    static async captureDashboard(): Promise<void> {
        // Service-account login for the headless browser — env only (was hard-coded).
        const shotUser = process.env.SCREENSHOT_USERNAME;
        const shotPass = process.env.SCREENSHOT_PASSWORD;
        if (!shotUser || !shotPass) {
            console.warn('[screenshot] SCREENSHOT_USERNAME / SCREENSHOT_PASSWORD not set — skipping capture');
            return;
        }
        try {
            const browser = await puppeteer.launch({ headless: true });
            const page = await browser.newPage();

            await page.setViewport({ width: 1920, height: 1080 })
            // Open the login page
            await page.goto('https://docmindsjmrh.imapps.in/login', { waitUntil: 'networkidle2' });

            // Perform login
            
            await page.type('input[name="username"]', shotUser);
            await page.type('input[name="password"]', shotPass);
            await Promise.all([
                page.click('form button[type="submit"]'),
                page.waitForNavigation({ waitUntil: 'networkidle2' }) // Wait for dashboard to load
            ]);

            // Navigate to the dashboard
            await page.goto('https://docmindsjmrh.imapps.in/analytics', { waitUntil: 'networkidle2' });
            console.log("⏳ Waiting for 30 seconds to load all data...");
            await new Promise(resolve => setTimeout(resolve, 30000));

            // Scroll to load all content
            await autoScroll(page);

            // Store screenshot
            const screenshotDir = path.join(__dirname, '../../screenshots');
            if (!fs.existsSync(screenshotDir)) {
                fs.mkdirSync(screenshotDir, { recursive: true });
            }

            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            // Random suffix — /files is public; a timestamp alone is guessable.
            const screenshotFileName = `dashboard-${timestamp}-${randomToken()}.png`;
            const screenshotPath = path.resolve(screenshotDir, screenshotFileName); // Normalize path

            console.log("🛠️ Screenshot Path (Local):", screenshotPath);
            await page.screenshot({ path: screenshotPath, fullPage: true });

            // --- DEPRECATED FTP upload (kept for reference) ---
            // const remoteFilePath = `/public_html/docminds/images/${screenshotFileName}`;
            // const imageUrl = await uploadToFTP(screenshotPath, remoteFilePath);

            // Store on the API server; serve via /files. WhatsApp must fetch by
            // URL, so use the absolute URL (requires PUBLIC_BASE_URL in env).
            const stored = saveFileToStorage(screenshotPath, 'images', screenshotFileName);
            const imageUrl = stored.absoluteUrl;

            await browser.close();

            // res.sendFile(screenshotPath);
            await sendWhatsAppMessage(imageUrl);
        } catch (error) {
            console.error('Error capturing screenshot:', error);
            // res.status(500).json({ error: 'Screenshot failed' });
        }
    }
}
// --- DEPRECATED: replaced by saveFileToStorage (local-file-store). Kept for
// reference / rollback. Re-enable the basic-ftp import + FTP_CONFIG above to use.
// async function uploadToFTP(localFilePath: string, remoteFilePath: string) {
//     const client = new Client();
//     client.ftp.verbose = true; // Enable logs
//     try {
//         await client.access(FTP_CONFIG);
//         console.log("✅ Connected to FTP Server!");
//         await client.ensureDir("/docminds/images");
//         const imageUrl = `https://inventionminds.com/docminds/images/${path.basename(remoteFilePath)}`
//         await client.uploadFrom(localFilePath, remoteFilePath);
//         console.log(`✅ Uploaded: ${remoteFilePath}`);
//         if (fs.existsSync(localFilePath)) {
//             fs.unlinkSync(localFilePath);
//             console.log(`🗑️ Deleted local file: ${localFilePath}`);
//         }
//         await client.close();
//         return imageUrl
//     } catch (error) {
//         console.error("❌ FTP Upload Error:", error);
//     }
// }
// Fixed autoScroll function
async function autoScroll(page: puppeteer.Page) {
    await page.evaluate(() => {
        return new Promise<void>((resolve) => {
            let totalHeight = 0;
            const distance = 100;
            const timer = setInterval(() => {
                const scrollHeight = document.body.scrollHeight;
                window.scrollBy(0, distance);
                totalHeight += distance;

                if (totalHeight >= scrollHeight) {
                    clearInterval(timer);
                    resolve();
                }
            }, 100);
        });
    });
}
function formatDateYear(date: Date): string {
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-based
    const year = date.getFullYear().toString().slice(-4); // Get last two digits of year
    return `${day}-${month}-${year}`;
  }
async function sendWhatsAppMessage(imageUrl: any) {
    try {
        const todayDate = new Date().toISOString().split('T')[0];
        console.log(todayDate)

        // ===== Pinnacle (commented out — migrated to GoBuzz) =====
        // const payload = {
        //     from: process.env.WHATSAPP_FROM_PHONE_NUMBER,
        //     to: await getRecipientPhones('dashboard_screenshot'),
        //     type: "template",
        //     message: { templateid: "735729", url: imageUrl, placeholders: [formatDateYear(new Date(todayDate))] }
        // };
        // const headers = { "Content-Type": "application/json", apikey: process.env.WHATSAPP_AUTH_TOKEN };
        // const response = await axios.post(process.env.WHATSAPP_API_URL_BULK!, payload, { headers });

        // ===== GoBuzz (dashboad_overview) — single-recipient, loop over DB recipients =====
        const recipients = await getRecipientPhones('dashboard_screenshot');
        for (const recipient of recipients) {
            const payload = {
                messaging_product: "whatsapp",
                recipient_type: "individual",
                to: formatGoBuzzNumber(recipient),
                type: "template",
                template: {
                    name: "dashboad_overview",
                    language: { code: "en" },
                    components: [
                        { type: "header", parameters: [{ type: "image", image: { link: imageUrl } }] },
                        { type: "body", parameters: [{ type: "text", text: formatDateYear(new Date(todayDate)) }] },
                    ],
                },
            };
            try {
                await sendGoBuzzMessage(payload);
                console.log("✅ GoBuzz dashboard screenshot sent to", recipient);
            } catch (err) {
                console.error("❌ GoBuzz screenshot send failed for", recipient);
            }
        }
        return;
    } catch (error) {
        console.error("❌ WhatsApp API Error:", error);
        throw error;
    }
}
export default ScreenshotController;
