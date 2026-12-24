

import { Request, Response } from 'express';
import { getRecipientPhones } from '../../service/notification-recipients';

import { notifyPendingAppointments } from './../appointments/appointment.controller';
import { messageSent } from './../appointments/appointment.controller';
import { adminAlertSent } from './../appointments/appointment.controller';
import { getActiveToday, sameRoom } from '../attendance/attendance.store';
import ScreenshotController from '../screenshot/screenshot.controller';
import axios from 'axios';
import https from 'https';
import { parse, isAfter, isBefore, subHours, setMinutes, setSeconds } from 'date-fns';
import * as dotenv from 'dotenv';
import * as cron from 'node-cron';
import prisma from '../../service/prisma-client';
import moment from 'moment-timezone';
import { start } from 'repl';
import { Console } from 'console';
import { callRepeatedAppointments, processRepeatedAppointments } from '../services/services.controller';
import { sendTherapyReminders } from '../therapy/therapy.controller';
import {
  recordAppointmentEvent,
  recordAppointmentEventSystem,
  slotSnapshot,
  subjectSnapshot,
} from '../../service/appointment-event';

// import { utcToZonedTime, format } from 'date-fns-tz';
dotenv.config();
const httpsAgent = new https.Agent({
  rejectUnauthorized: false
});

// ===== GoBuzz WhatsApp config + sender (migrated from Pinnacle) =====
// GoBuzz (api.app.gobuzzmarketing.com) is fronted by Pinbot and serves a
// *.pinbot.ai cert, so we accept that specific hostname mismatch and nothing else.
const GOBUZZ_API_BASE = process.env.GOBUZZ_API_BASE || "https://api.app.gobuzzmarketing.com/v3";
const GOBUZZ_PHONE_NUMBER_ID = process.env.GOBUZZ_PHONE_NUMBER_ID; // set in .env (no default)
const GOBUZZ_API_KEY = process.env.GOBUZZ_API_KEY;
const templateLang = "en";

const gobuzzHttpsAgent = new https.Agent({
  checkServerIdentity: (host, cert) => {
    const altNames = (cert.subjectaltname || "").split(",").map((s) => s.trim().toLowerCase());
    if (altNames.includes("dns:pinbot.ai") || altNames.includes("dns:*.pinbot.ai")) return undefined;
    return new Error(`Unexpected certificate for ${host}: ${cert.subjectaltname}`);
  },
});

/** GoBuzz `to` needs a country code; DB numbers may be bare 10-digit. */
export function formatGoBuzzNumber(phoneNumber: string): string {
  const digits = (phoneNumber || "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

/** Send one GoBuzz template message (single recipient). */
export async function sendGoBuzzMessage(payload: any) {
  const endpoint = `${GOBUZZ_API_BASE}/${GOBUZZ_PHONE_NUMBER_ID}/messages`;
  try {
    const response = await axios.post(endpoint, payload, {
      headers: { "Content-Type": "application/json", apikey: GOBUZZ_API_KEY },
      httpsAgent: gobuzzHttpsAgent,
    });
    return response;
  } catch (error: any) {
    console.error(
      "[GoBuzz] send FAILED to:", payload?.to,
      "template:", payload?.template?.name,
      "status:", error?.response?.status,
      "data:", JSON.stringify(error?.response?.data) || error?.message
    );
    throw error;
  }
}

export const sendWhatsAppMessage = async (req: Request, res: Response) => {
  // Anonymous (old website build): the 'received' acknowledgement is now sent by
  // POST /appointments from the saved row. Answer OK without sending, so an
  // anonymous caller can no longer pick the recipient or the text.
  if (!req.user) {
    res.status(200).json({ message: 'Acknowledgement is sent by the server when the booking is saved' });
    return;
  }
  console.log('req.body:', req.body);
  const { doctorName, time, date, patientPhoneNumber, doctorPhoneNumber, status, requestVia, prefix } = req.body;
  let patientName = req.body.patientName;
  patientName = prefix + ' ' + patientName;
  console.log(patientName, doctorName, time, date, patientPhoneNumber, doctorPhoneNumber, status);
  // const date = formatDateYear(date)

  const url = process.env.WHATSAPP_API_URL;
  const headers = {
    "Content-Type": "application/json",
    apikey: process.env.WHATSAPP_AUTH_TOKEN,
  };
  const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
  let payload = {};

  // Message for Patient (regardless of the status)
  if (status !== 'received') {
  }
  if (status === 'received') {
    // ===== GoBuzz (request_appt) =====
    payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "request_appt", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(patientName) },
        { type: "text", text: String(doctorName) },
      ] }] },
    };
  }
  // Message for Doctor (only if the status is 'confirmed')
  if (status === 'confirmed' || status === 'cancelled' || status === 'rescheduled') {
    // ===== GoBuzz (doctor_appts_status) =====
    payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
      template: { name: "doctor_appts_status", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(status) },
        { type: "text", text: String(patientName) },
        { type: "text", text: String(time) },
        { type: "text", text: formatDateYear(new Date(date)) },
      ] }] },
    };
    let patientPayload: any = {};
    if (requestVia === 'Walk-In') {
      // ===== GoBuzz (doctor_appts_status — patient variant) =====
      patientPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
        template: { name: "doctor_appts_status", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(patientName) },
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(status) },
          { type: "text", text: String(time) },
          { type: "text", text: formatDateYear(new Date(date)) },
        ] }] },
      };
      const patientResponse = await sendGoBuzzMessage(patientPayload);
      res.status(200).json({ message: 'WhatsApp message(s) sent successfully', response: patientResponse.data });
    }
    else if (status === 'cancelled') {
      // ===== GoBuzz (patient_cancel_message) =====
      patientPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
        template: { name: "patient_cancel_message", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(patientName) },
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(time) },
          { type: "text", text: formatDateYear(new Date(date)) },
        ] }] },
      };
      const patientResponse = await sendGoBuzzMessage(patientPayload);
      res.status(200).json({ message: 'WhatsApp message(s) sent successfully', response: patientResponse.data });
    }
    else {
      // ===== GoBuzz (appt_status) =====
      patientPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
        template: { name: "appt_status", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(patientName) },
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(status) },
          { type: "text", text: String(time) },
          { type: "text", text: formatDateYear(new Date(date)) },
        ] }] },
      };
      const patientResponse = await sendGoBuzzMessage(patientPayload);
      res.status(200).json({ message: 'WhatsApp message(s) sent successfully', response: patientResponse.data });
    }
    console.log(payload, 'payload for doctor');
  }
  if (status === 'completed') {
    // ===== GoBuzz (thank_you) =====
    payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "thank_you", language: { code: "en" }, components: [{ type: "body", parameters: [] }] },
    };
  }


  try {
    const response = await sendGoBuzzMessage(payload);
    res.status(200).json({ message: 'WhatsApp message(s) sent successfully', response: response.data });
  } catch (error) {
    res.status(500).json({
      error: 'Failed to send WhatsApp message(s)',
      details: (error as any).response ? (error as any).response.data : (error as any).message
    });
  }
};

function formatDate(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-based
  const year = date.getFullYear().toString().slice(-4); // Get last two digits of year
  return `${year}-${month}-${day}`;
}
function formatDateYear(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-based
  const year = date.getFullYear().toString().slice(-4); // Get last two digits of year
  return `${day}-${month}-${year}`;
}
// // Function to check appointments and send reminders
export const checkAndSendReminders = async () => {
  try {
    const usEasternTime = moment.tz("America/New_York");

    // Convert US Eastern Time to Indian Standard Time (IST)
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");
    console.log(indianTime, 'indianTime')

    // Store the date and time in two separate variables
    const indianDate = indianTime.format('YYYY-MM-DD');
    const indianTimeOnly = indianTime.format('HH:mm:ss');

    // Print the converted date and time
    console.log("Indian Date:", indianDate);
    console.log("Indian Time:", indianTimeOnly);

    // Find appointments for tomorrow (1 day before)
    // const tomorrow = new Date();
    // tomorrow.setDate(tomorrow.getDate() + 1); // Add 1 day to today's date
    // const tomorrowDateString = isoString.split('T')[0]; // Convert to ISO format  
    // console.log(tomorrowDateString);
    let tomorrow = new Date(indianDate.split('T')[0]);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowDateString = tomorrow.toISOString().split('T')[0];
    console.log(tomorrowDateString, 'tomorrow')
    // console.log(formatDate(tomorrow),'tomorrow in formatdate');

    const today = new Date(indianDate.split('T')[0]);
    today.setDate(today.getDate());
    const todayDateString = today.toISOString().split('T')[0];
    console.log(todayDateString, 'today');

    const appointmentsTomorrow = await prisma.appointment.findMany({
      where: {
        date: tomorrowDateString,
        remainder1Sent: false,
        status: 'confirmed'
      }
    });

    // Send reminder for tomorrow's appointments
    appointmentsTomorrow.forEach(async (appointment) => {
      if (appointment.date == tomorrowDateString) {
        // Send a message to the patient
        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          "Content-Type": "application/json",
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
        let prefix = appointment.prefix || '';
        const name = prefix + ' ' + appointment.patientName;

        // const messages = [
        //     // Message for Patient
        //     {
        //         "coding": "1",
        //         "id": "15b0cc79c0da45771662021",
        //         "msgtype": "1",
        //         "text": "",
        //         "templateinfo": `1489537~${appointment.patientName}~${appointment.doctorName}~${appointment.date}~${appointment.time}`,
        //         "addresses": [
        //             {
        //                 "to": appointment.phoneNumber,
        //                 "from": fromPhoneNumber,
        //             }
        //         ]
        //     },
        //     // Message for Doctor
        // ];

        // const data = {
        //     "apiver": "1.0",
        //     "whatsapp": {
        //         "ver": "2.0",
        //         "dlr": {
        //             "url": ""
        //         },
        //         "messages": messages
        //     }
        // };
        // ===== GoBuzz (24_hours) =====
        const payload = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(appointment.phoneNumber), type: "template",
          template: { name: "24_hours", language: { code: "en" }, components: [{ type: "body", parameters: [
            { type: "text", text: String(name) },
            { type: "text", text: String(appointment.doctorName) },
            { type: "text", text: String(appointment.time) },
            { type: "text", text: formatDateYear(new Date(appointment.date)) },
          ] }] },
        };


        try {
          const response = await sendGoBuzzMessage(payload);
          if (response.data.code === '200') {
            console.log({
              message: 'WhatsApp message sent successfully',
              data: response.data, // Optional: Include response data
            });
          }
          else {
            console.log({
              message: 'Failed to send',
              data: response.data
            })
          }
          console.log(payload);
          let success = 'true'
          if (success === 'true') {
            const apiKey = process.env.SMS_API_KEY;
            const apiUrl = process.env.SMS_API_URL;
            const sender = process.env.SMS_SENDER;
            // let success_message = `Namaste ${name}, This is a kind reminder of your upcoming appointment with ${appointment.doctorName} is scheduled for tomorrow, ${formatDateYear(new Date(appointment.date))} at ${appointment.time}. Thank you. Regards, Team Rashtrotthana`;
            let success_message = `Namaste ${name}, This is a gentle reminder regarding your appointment with ${appointment.doctorName} scheduled at ${appointment.time} on ${formatDateYear(new Date(appointment.date))}. Kindly note that this is an indicative time and the actual appointment time may vary. Please contact 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana.`
            const dltTemplateIdfordoctor = process.env.SMS_DLT_TE_ID_FOR_TOMORROW;
            const urlforComplete = `${apiUrl}/${sender}/${appointment.phoneNumber}/${encodeURIComponent(success_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdfordoctor}`;
            const responseofcomplete = await axios.get(urlforComplete);
            console.log('SMS sent successfully to patient', responseofcomplete.data);
          }
          await prisma.appointment.update({
            where: { id: appointment.id },
            data: { remainder1Sent: true }
          });
          console.log('WhatsApp message(s) sent successfully');
          console.log(`Reminder sent for tomorrow's appointment: ${name}`);
        } catch (error) {
          console.error('Failed to send WhatsApp message(s):', (error as any).response ? (error as any).response.data : (error as any).message);
        }

      }


    });

    // const now = new Date(isoString.split('T')[0]);  // Get the current time
    // console.log('Current time (local):', now);

    // // Add 4 hours to the current time
    // const fourHoursLater = new Date(now.getTime() + 4 * 60 * 60 * 1000); // Add 4 hours
    // const fourHoursTimeString = fourHoursLater.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    // const fiveHoursLater = new Date(now.getTime() + 5 * 60 * 60 * 1000); // Add 5 hours
    // const fiveHoursTimeString = fiveHoursLater.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    // console.log('4 hours later (local):', fourHoursLater);
    console.log(indianDate, 'isoString');
    const now = new Date(indianDate);
    // const timeiso = indianTime;
    console.log('Current time (local) in get time:', indianTimeOnly);


    // Add 4 hours to the current time
    // const fourHoursLater = new Date(now.getTime() + 4 * 60 * 60 * 1000); // Add 4 hours
    // const fourHoursTimeString = fourHoursLater.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const indianTimePlus4 = indianTime.clone().add(4, 'hours');
    const indianTimePlus4Str = indianTimePlus4.format('HH:mm');
    const indianTimePlus5 = indianTime.clone().add(5, 'hours');
    const indianTimePlusHoursStr = indianTimePlus5.format('HH:mm');

    // Add 5 hours to the current time
    // const fiveHoursLater = new Date(now.getTime() + 5 * 60 * 60 * 1000); // Add 5 hours
    // const fiveHoursTimeString = fiveHoursLater.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

    console.log('4 hours later (local):', indianTimePlus4Str);
    // console.log('4 hours time string (local, 24-hour format):', fourHoursTimeString);
    console.log('5 hours later (local):', indianTimePlusHoursStr);
    // console.log('5 hours time string (local, 24-hour format):', fiveHoursTimeString);
    // console.log('4 hours time string (local, 24-hour format):', fourHoursTimeString);
    // Helper function to convert time (HH:mm) to minutes for comparison
    function convertTimeToMinutes(time: string): number {
      const [hours, minutes] = time.split(':').map(Number);  // Split and convert to numbers
      return hours * 60 + minutes;  // Convert to minutes
    }

    // Calculate 4 hours before appointment start time
    function calculateReminderTime(startTime: string): string {
      const startTimeInMinutes = convertTimeToMinutes(startTime); // Convert start time to minutes
      const reminderTimeInMinutes = startTimeInMinutes - (4 * 60); // Subtract 4 hours (in minutes)
      const reminderHour = Math.floor(reminderTimeInMinutes / 60); // Get hour
      const reminderMinutes = reminderTimeInMinutes % 60; // Get minutes

      // Format the reminder time as HH:mm (24-hour format)
      return `${reminderHour.toString().padStart(2, '0')}:${reminderMinutes.toString().padStart(2, '0')}`;
    }

    // Loop through all appointments and calculate 4 hours before the start time
    const appointmentsToday = await prisma.appointment.findMany({
      where: {
        date: todayDateString, // For tomorrow's appointments
        remainder2Sent: false,
        status: 'confirmed' // To avoid re-sending reminders
      }
    });

    console.log(appointmentsToday, 'appointmentsToday');
    // Utility function to convert 12-hour time format to 24-hour format
    const convertTo24HourFormat = (time: string): { hours: number, minutes: number } => {
      const period = time.slice(-2); // Extract AM or PM
      let [hours, minutes] = time.slice(0, -2).split(':').map(Number); // Extract hour and minutes as numbers

      if (period.toLowerCase() === 'pm' && hours < 12) {
        hours += 12; // Add 12 hours if it's PM and not 12 PM
      } else if (period.toLowerCase() === 'am' && hours === 12) {
        hours = 0; // Convert 12 AM to 00 hours
      }

      return { hours, minutes };
    };

    // Send reminder for today, 4 hours before the appointment
    appointmentsToday.forEach(async (appointment) => {
      const startTime = appointment.time.trim(); // Example format: '01:15 PM'
      console.log(startTime, 'startTime');
      // Convert start time to 24-hour format
      const { hours: startTimeHour, minutes: startTimeMinute } = convertTo24HourFormat(startTime);
      console.log(startTimeHour, 'startTimeHour');

      // Extract hours for checking
      const fourHoursLater = Number(indianTimePlus4Str.split(':')[0]); // Extract hour for 4 hours later
      const fiveHoursLater = Number(indianTimePlusHoursStr.split(':')[0]); // Extract hour for 5 hours later

      // Log debug information (optional)
      console.log(indianTimePlus4Str, 'four', indianTimePlusHoursStr, 'five');
      console.log('Start time hour:', startTimeHour, 'Four hours later:', fourHoursLater, 'Five hours later:', fiveHoursLater);


      if (startTimeHour >= fourHoursLater && startTimeHour < fiveHoursLater) {
        console.log('Sending reminder for 4 hours before appointment:', appointment.patientName);
        // Send a message to the patient
        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          "Content-Type": "application/json",
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
        let prefix = appointment.prefix || '';
        const name = prefix + ' ' + appointment.patientName;

        // const messages = [
        //     // Message for Patient
        //     {
        //         "coding": "1",
        //         "id": "15b0cc79c0da45771662021",
        //         "msgtype": "1",
        //         "text": "",
        //         "templateinfo": `1489438~${appointment.patientName}~${appointment.doctorName}~${appointment.date}~${appointment.time}`,
        //         "addresses": [
        //             {
        //                 "to": appointment.phoneNumber,
        //                 "from": fromPhoneNumber,
        //             }
        //         ]
        //     },
        //     // Message for Doctor
        // ];

        // const data = {
        //     "apiver": "1.0",
        //     "whatsapp": {
        //         "ver": "2.0",
        //         "dlr": {
        //             "url": ""
        //         },
        //         "messages": messages
        //     }
        // };
        // ===== GoBuzz (4_hour) =====
        const payload1 = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(appointment.phoneNumber), type: "template",
          template: { name: "4_hour", language: { code: "en" }, components: [{ type: "body", parameters: [
            { type: "text", text: String(name) },
            { type: "text", text: String(appointment.doctorName) },
            { type: "text", text: String(appointment.time) },
            { type: "text", text: formatDateYear(new Date(appointment.date)) },
          ] }] },
        };


        try {
          const response = await sendGoBuzzMessage(payload1);
          if (response.data.code === '200') {
            console.log({
              message: 'WhatsApp message sent successfully',
              data: response.data, // Optional: Include response data
            });
          }
          else {
            console.log({
              message: 'Failed to send',
              data: response.data
            })
          }
          console.log('WhatsApp message(s) sent successfully', payload1);
          console.log('WhatsApp message(s) sent successfully');
          let success = 'true'
          if (success === 'true') {
            const apiKey = process.env.SMS_API_KEY;
            const apiUrl = process.env.SMS_API_URL;
            const sender = process.env.SMS_SENDER;
            // let success_message = `Namaste ${name}, This is a gentle reminder of your upcoming appointment with ${appointment.doctorName} is scheduled for today, ${formatDateYear(new Date(appointment.date))} at ${appointment.time}. Please note: 1. Kindly arrive at least 10 minutes prior to complete the billing process. 2. Appointments are attended on a first-come, first-served basis. 3. Delays may occur if the doctor is handling an emergency. Thank you for your cooperation. Regards, Team Rashtrotthana`;
            let success_message = `Namaste ${name},This is a gentle reminder regarding your appointment with ${appointment.doctorName} that is scheduled for today ${appointment.time}  on ${formatDateYear(new Date(appointment.date))}.Please note:1. Kindly arrive at least 10 minutes prior to complete the registration process.2. Your appointment may be delayed if the doctor is handling an emergency.Thank you for your cooperation. For further assistance please contact 080 6923 9999.Regards,Team Rashtrotthana`
            const dltTemplateIdfordoctor = process.env.SMS_DLT_TE_ID_FOR_REMAINDER;
            const urlforComplete = `${apiUrl}/${sender}/${appointment.phoneNumber}/${encodeURIComponent(success_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdfordoctor}`;
            const responseofcomplete = await axios.get(urlforComplete);
            console.log('SMS sent successfully to patient', responseofcomplete.data);
          }
          await prisma.appointment.update({
            where: { id: appointment.id },
            data: { remainder2Sent: true }
          });
          console.log(`Reminder sent for 4 hours before appointment: ${name}`);
        } catch (error) {
          console.error('Failed to send WhatsApp message(s):', (error as any).response ? (error as any).response.data : (error as any).message);
        }

      }
      // await sendWhatsAppMessage(
      //     appointment.patientName, 
      //     appointment.doctorName, 
      //     appointment.time,  // Slot like "10:00-10:20"
      //     appointment.date, 
      //     appointment.patientPhoneNumber, 
      //     appointment.doctorPhoneNumber, 
      //     'Reminder: Your appointment is in 4 hours'
      // );
      // await prisma.appointment.update({
      //     where: { id: appointment.id },
      //     data: { remainder2Sent: true }
      // });

    });

  } catch (error) {
    console.error('Error checking and sending reminders:', error);
  }
};

// export const CornSchedular = async (req: Request, res: Response) => { 
// cron.schedule('0 * * * *', () => {
//     // Get the current time in Indian Standard Time (IST)
//     const currentIST = moment().tz('Asia/Kolkata');

//     // Log the current IST time
//     console.log(`Cron job started at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

//     // Use the IST time in your logic
//     checkAndSendReminders(); // Modify the function to accept the current IST if necessary
//     remainderForAdmin();
// });
// };
export const CornSchedular = async (req: Request, res: Response) => {
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // Run the required tasks
    await checkAndSendReminders();
    await remainderForAdmin();
    await reminderForServices();

    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Hourly task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}

export const sendAppointmentReminders = async (req: Request, res: Response) => {
  res.status(200).json({ message: 'Reminder job is running in the background' });
};

export const sendWhatsAppChatbot = async (req: Request, res: Response) => {
  // Anonymous (old website chatbot): sent by the server now — POST /appointments
  // for bookings, /email/send-email-lab for doorstep requests.
  if (!req.user) {
    res.status(200).json({ message: 'Acknowledgement is sent by the server when the request is saved' });
    return;
  }
  try {
    const { patientName, service, patientPhoneNumber } = req.body;
    const url = process.env.WHATSAPP_API_URL;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    // const messages = [];
    // messages.push({
    //     "coding": "1",
    //     "id": "15b0cc79c0da45771662021",
    //     "msgtype": "1",
    //     "text": "",
    //     "templateinfo": `1490445~${patientName}~${service}`,
    //     "type": "",
    //     "contenttype": "",
    //     "filename": "",
    //     "mediadata": "",
    //     "b_urlinfo": "",
    //     "addresses": [
    //         {
    //             "seq": "6310710c80900d37f7b9-20220901",
    //             "to": patientPhoneNumber,
    //             "from": fromPhoneNumber,
    //             "tag": ""
    //         }
    //     ]
    // });

    // const data = {
    //     "apiver": "1.0",
    //     "whatsapp": {
    //         "ver": "2.0",
    //         "dlr": {
    //             "url": ""
    //         },
    //         "messages": messages
    //     }
    // };
    // ===== GoBuzz (chatbot_appointment_received) =====
    const payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "chatbot_appointment_received", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(patientName) },
        { type: "text", text: String(service) },
      ] }] },
    };

    try {
      const response = await sendGoBuzzMessage(payload);
      res.status(200).json({ message: 'WhatsApp message(s) sent successfully', response: response.data });
    } catch (error) {
      res.status(500).json({
        error: 'Failed to send WhatsApp message(s)',
        details: (error as any).response ? (error as any).response.data : (error as any).message
      });
    }

  } catch (error) {
    console.error('Error sending WhatsApp message:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export const sendDoctorMessage = async () => {
  try {
    const indianTime = moment.tz("Asia/Kolkata");
    const tomorrow = indianTime.clone().add(1, 'day').format('YYYY-MM-DD');
    console.log(tomorrow)

    // Fetch all doctors who have appointments tomorrow
    const appointmentsTomorrow = await prisma.appointment.findMany({
      where: {
        date: tomorrow,
        status: 'confirmed',
      },
      select: {
        doctorId: true,
        doctorName: true,
        date: true,
      },
    });
    console.log('Appointments for tomorrow:', appointmentsTomorrow);
    // Get doctor phone numbers from the doctor table
    const doctorIds = [...new Set(appointmentsTomorrow.map(app => app.doctorId).filter(id => id !== null))];
    const doctors = await prisma.doctor.findMany({
      where: {
        id: { in: doctorIds },
      },
      select: {
        id: true,
        phone_number: true,
        availability: true
      },
    });
    // Determine tomorrow's weekday (e.g., 'mon', 'tue')
    const tomorrowDay = indianTime.clone().add(1, 'day').format('ddd').toLowerCase();
    // Create a map to get the phone number by doctor ID
    const doctorPhoneMap = new Map(doctors.map(doctor => [doctor.id, doctor.phone_number]));

    // Create a map to store the appointment count per doctor
    const doctorAppointmentsMap = new Map();

    // Group appointments by doctor ID
    appointmentsTomorrow.forEach(appointment => {
      if (appointment.doctorId !== null) {
        if (!doctorAppointmentsMap.has(appointment.doctorId)) {
          doctorAppointmentsMap.set(appointment.doctorId, {
            doctorName: appointment.doctorName,
            appointments: [],
          });
        }
        doctorAppointmentsMap.get(appointment.doctorId).appointments.push(appointment);
      }
    });

    // Send message to each doctor
    for (const [doctorId, { doctorName, appointments }] of doctorAppointmentsMap) {
      const appointmentCount = appointments.length;
      const doctorPhoneNumber = doctorPhoneMap.get(doctorId);

      if (doctorPhoneNumber) {
        const doctor = doctors.find(doc => doc.id === doctorId);

        // Extract availability for tomorrow
        const allUpdatedAtNull = doctor!.availability.every((avail: any) => !avail.updatedAt);
        let latestTimestamp: string | null = null;

        if (!allUpdatedAtNull) {
          const maxTimestamp = doctor!.availability
            .filter((avail: any) => avail.updatedAt)
            .map((avail: any) => new Date(avail.updatedAt).getTime())
            .reduce((max: any, curr: any) => Math.max(max, curr), 0);
          latestTimestamp = new Date(maxTimestamp).toISOString();
        }

        const latestAvailability = allUpdatedAtNull
          ? doctor!.availability
          : doctor!.availability.filter((avail: any) => new Date(avail.updatedAt).toISOString() === latestTimestamp);

        // Get tomorrow's availability
        const tomorrowAvailability = latestAvailability.find((avail: any) => avail.day.toLowerCase() === tomorrowDay);
        const availableFromTime = tomorrowAvailability ? tomorrowAvailability.availableFrom : "Not Provided";

        console.log("doctor Message")
        const message = `Namaste Dr. ${doctorName}, you have ${appointmentCount} appointment(s) scheduled for tomorrow, ${tomorrow}. Please check your schedule for more details.`;

        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          "Content-Type": "application/json",
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
        console.log('message:', message);

        // const messages = [
        //     // Message for Patient
        //     {
        //         "coding": "1",
        //         "id": "15b0cc79c0da45771662021",
        //         "msgtype": "1",
        //         "text": "",
        //         "templateinfo": `1495858~${doctorName}~${appointmentCount}~${tomorrow}`,
        //         "addresses": [
        //             {   
        //                 "seq": "6310710c80900d37f7b9-20220901",
        //                 "to": doctorPhoneNumber,
        //                 "from": fromPhoneNumber,
        //             }
        //         ]
        //     },
        //     // Message for Doctor
        // ];

        // const data = {
        //     "apiver": "1.0",
        //     "whatsapp": {
        //         "ver": "2.0",
        //         "dlr": {
        //             "url": ""
        //         },
        //         "messages": messages
        //     }
        // };
        // ===== GoBuzz (doctor_summary) =====
        const payload = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
          template: { name: "doctor_summary", language: { code: "en" }, components: [{ type: "body", parameters: [
            { type: "text", text: String(doctorName) },
            { type: "text", text: String(appointmentCount) },
            { type: "text", text: String(tomorrow) },
            { type: "text", text: String(availableFromTime) },
          ] }] },
        };


        try {
          await sendGoBuzzMessage(payload);
          console.log(`WhatsApp message sent successfully to ${doctorName}`);
        } catch (error) {
          console.error('Failed to send WhatsApp message(s):', (error as any).response ? (error as any).response.data : (error as any).message);
        }
      }
    }
  }
  catch (error) {
    console.error('Error sending WhatsApp message:', error);
    // res.status(500).json({ error: 'Internal server error' });
  }
}

export const timeNineRemainder = async (req: Request, res: Response) => {
  // cron.schedule('0 21 * * *', async () => {
  //   console.log('Running scheduled task to send doctor appointment reminders and screenshot');
  //   await sendDoctorMessage();
  //   await ScreenshotController.captureDashboard();
  // }, {
  //   timezone: 'Asia/Kolkata',
  // });
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // Run the required tasks
    // await markComplete()
    await sendDoctorMessage();
    // await ScreenshotController.captureDashboard();
    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Hourly task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}

export const timeElevenRemainder = async (req: Request, res: Response) => {
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // Run the required tasks
    await markComplete();
    await markCompleteRadio();

    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Hourly task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}
export const timeThreeRemainder = async (req: Request, res: Response) => {
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // Run the required tasks
    await markComplete()

    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Hourly task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}

function formatTime(date: Date): string {
  return `${date.getHours()}:${date.getMinutes()} ${date.getHours() >= 12 ? 'PM' : 'AM'}`;
}
export const remainderForAdmin = async () => {
  try {
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const currentTime = indianDate;
    const oneHourAgo = subHours(currentTime, 1); // One hour ago

    // Get the hour range to check appointments
    const startHour = setMinutes(setSeconds(oneHourAgo, 0), 0); // Start of the previous hour (e.g., 4:00 PM if current is 5:00 PM)
    const endHour = setMinutes(setSeconds(currentTime, 0), 0); // Start of the current hour (e.g., 5:00 PM)

    const pendingRequests = await prisma.appointment.findMany({
      where: {
        status: 'pending',
      },
    });
    console.log('Pending Requests:', pendingRequests);

    if (pendingRequests.length > 0) {
      const newNotification = await prisma.notification.create({
        data: {
          type: 'appointment_request',
          title: 'Reminder for Pending Request',
          message: `${pendingRequests.length} appointment requests are pending. Kindly check`,
          entityType: 'reminder',
          isCritical: false,
          targetRole: 'sub_admin', // Associate the notification with the specific receptionist
        },
      });
      notifyPendingAppointments(newNotification)
    }

    // Fetch confirmed appointments for today that fall within the previous hour
    const pendingAppointments = await prisma.appointment.findMany({
      where: {
        date: {
          equals: currentTime.toISOString().split('T')[0], // Appointments for today
        },
        checkedIn: false,
        status: 'confirmed',
        time: {

          lt: formatTime(endHour),    // Less than start of the current hour
        },
      },
      include: {
        doctor: true
      }
    });
    console.log('Pending Appointments:', pendingAppointments);
    // Step 4: If there are pending appointments, create a notification for sub-admin
    if (pendingAppointments.length > 0) {
      const receptionists = await prisma.user.findMany({
        where: {
          role: 'sub_admin',
          isReceptionist: true, // Assuming `isReceptionist` is a boolean column in the `user` table
        },
      });

      if (receptionists.length === 0) {
        console.log('No receptionists found to send the notification');
        return;
      }
      //   for (const receptionist of receptionists) {
      const newNotification = await prisma.notification.create({
        data: {
          type: 'appointment_remainder',
          title: 'Reminder',
          message: `${pendingAppointments.length} appointments require action. Please mark them as complete or cancel`,
          entityType: 'reminder',
          isCritical: false,
          targetRole: 'sub_admin' // Associate the notification with the specific receptionist
        },
      });
      notifyPendingAppointments(newNotification)

      console.log(`Notification sent to receptionist: `, newNotification);



    } else {
      console.log('No confirmed appointments found for the upcoming hour.');
    }
  }
  catch (error) {
    console.error('Error sending Notification message:', error);
    // res.status(500).json({ error: 'Internal server error' });
  }
}
export const reminderForServices = async () => {
  try {
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const currentTime = indianDate;
    const oneHourAgo = subHours(currentTime, 1); // One hour ago

    // Get the hour range to check services
    const startHour = setMinutes(setSeconds(oneHourAgo, 0), 0); // Start of the previous hour (e.g., 4:00 PM if current is 5:00 PM)
    const endHour = setMinutes(setSeconds(currentTime, 0), 0); // Start of the current hour (e.g., 5:00 PM)

    // Fetch pending services
    const pendingServices = await prisma.service.findMany({
      where: {
        appointmentStatus: 'pending',
      },
    });

    console.log('Pending Services:', pendingServices);

    if (pendingServices.length > 0) {
      const newNotification = await prisma.notification.create({
        data: {
          type: 'service_request',
          title: 'Reminder for Pending Service Requests',
          message: `${pendingServices.length} service requests are pending. Kindly check.`,
          entityType: 'reminder',
          isCritical: false,
          targetRole: 'sub_admin',
        },
      });
      notifyPendingAppointments(newNotification);
    }
    console.log('Notification sent for pending service requests.', currentTime.toISOString().split('T')[0], formatTime(endHour));
    // Fetch confirmed services for today that fall within the previous hour
    const confirmedServices = await prisma.service.findMany({
      where: {
        appointmentDate: {
          equals: currentTime.toISOString().split('T')[0], // Services for today
        },
        checkedIn: false,
        appointmentTime: {
          lt: formatTime(endHour), // Less than the start of the current hour
        },
      },
    });

    console.log('Confirmed Services:', confirmedServices);

    // If there are confirmed services, create a notification for sub-admin
    if (confirmedServices.length > 0) {
      const subAdmins = await prisma.user.findMany({
        where: {
          role: 'sub_admin',
          isReceptionist: true
        },
      });

      if (subAdmins.length === 0) {
        console.log('No sub-admins found to send the notification');
        return;
      }

      // for (const subAdmin of subAdmins) {
      const newNotificationforRemainder = await prisma.notification.create({
        data: {
          type: 'service_reminder',
          title: 'Reminder',
          message: `${confirmedServices.length} services require action. Please mark them as complete or cancel.`,
          entityType: 'reminder',
          isCritical: false,
          targetRole: 'sub_admin' // Associate the notification with the specific sub-admin
        },
      });
      notifyPendingAppointments(newNotificationforRemainder);
      console.log(`Notification sent to sub-admin: `, newNotificationforRemainder);

    } else {
      console.log('No confirmed services found for the upcoming hour.');
    }
  } catch (error) {
    console.error('Error sending service reminder notification:', error);
  }
};

export const sendServiceWhatsappMessage = async (req: Request, res: Response) => {
  try {
    const { firstName, lastName, packageName, phoneNumber, appointmentDate, appointmentTime, appointmentStatus, requestVia, prefix } = req.body;
    let payload = {};
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    // API endpoint
    const url = process.env.WHATSAPP_API_URL;

    const name = `${prefix} ${firstName} ${lastName}`;
    if (appointmentStatus === 'Confirm' || appointmentStatus === 'confirmed' || appointmentStatus === 'rescheduled') {
      // Prepare the payload
      // ===== GoBuzz (package_confirm) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "package_confirm", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(packageName) },
          { type: "text", text: String(appointmentStatus) },
          { type: "text", text: String(appointmentTime) },
          { type: "text", text: formatDateYear(new Date(appointmentDate)) },
        ] }] },
      };
    }
    else if (appointmentStatus === 'cancelled' || appointmentStatus === 'Cancel' || appointmentStatus === 'Cancelled') {
      const time = appointmentStatus === 'pending' ? '' : appointmentTime;

      // ===== GoBuzz (package_cancel) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "package_cancel", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(packageName) },
          { type: "text", text: formatDateYear(new Date(appointmentDate)) },
        ] }] },
      };
    }
    else {
      // ===== GoBuzz (package_received) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "package_received", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(packageName) },
        ] }] },
      };


    }
    // API key for authorization
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN, // Replace with your actual API key
    };

    // Send via GoBuzz
    const response = await sendGoBuzzMessage(payload);

    // Log the response
    console.log('WhatsApp message sent successfully:1', response.data);

    // Send a success response
    res.status(200).json({
      status: "success",
      message: "WhatsApp message sent successfully.2",
      data: response.data,
    });
  } catch (error) {
    console.error('Error sending WhatsApp message:', error);

    // Send an error response
    res.status(500).json({
      status: "error",
      message: "Failed to send WhatsApp message."
    });
  }
};
export const sendRadiologyMessage = async (req: Request, res: Response) => {
  try {
    const { firstName, lastName, radioServiceName, phoneNumber, appointmentDate, appointmentTime, appointmentStatus, requestVia, prefix } = req.body;
    let payload = {};
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    // API endpoint
    const url = process.env.WHATSAPP_API_URL;

    const name = `${prefix} ${firstName} ${lastName}`;
    if (appointmentStatus === 'Confirm' || appointmentStatus === 'confirmed' || appointmentStatus === 'rescheduled') {
      // Prepare the payload
      // ===== GoBuzz (radiology_service) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "radiology_service", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(radioServiceName) },
          { type: "text", text: String(appointmentStatus) },
          { type: "text", text: String(appointmentTime) },
          { type: "text", text: formatDateYear(new Date(appointmentDate)) },
        ] }] },
      };
    }
    else if (appointmentStatus === 'cancelled' || appointmentStatus === 'Cancel' || appointmentStatus === 'Cancelled') {
      const time = appointmentStatus === 'pending' ? '' : appointmentTime;

      // ===== GoBuzz (radiology_appt_cancel) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "radiology_appt_cancel", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(radioServiceName) },
          { type: "text", text: formatDateYear(new Date(appointmentDate)) },
        ] }] },
      };
    }
    else {
      // ===== GoBuzz (package_received) =====
      payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "package_received", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(name) },
          { type: "text", text: String(radioServiceName) },
        ] }] },
      };


    }
    // API key for authorization
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN, // Replace with your actual API key
    };

    // Send via GoBuzz
    const response = await sendGoBuzzMessage(payload);

    // Log the response
    console.log('WhatsApp message sent successfully:1', response.data);

    // Send a success response
    res.status(200).json({
      status: "success",
      message: "WhatsApp message sent successfully.2",
      data: response.data,
    });
  } catch (error) {
    console.error('Error sending WhatsApp message:', error);

    // Send an error response
    res.status(500).json({
      status: "error",
      message: "Failed to send WhatsApp message."
    });
  }
};

export const sendAdminMessage = async (req: Request, res: Response) => {
  try {
    const { doctorName, departmentName, startDate, endDate, adminPhoneNumber } = req.body;
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL_BULK;
    // ===== GoBuzz (leave_request) — single-recipient; adminPhoneNumber may be an array =====
    const adminRecipients = Array.isArray(adminPhoneNumber) ? adminPhoneNumber : [adminPhoneNumber];
    for (const recipient of adminRecipients) {
      const payload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(recipient), type: "template",
        template: { name: "leave_request", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(departmentName) },
          { type: "text", text: formatDateYear(new Date(startDate)) },
          { type: "text", text: formatDateYear(new Date(endDate)) },
        ] }] },
      };
      try { await sendGoBuzzMessage(payload); } catch (e) { console.error("[GoBuzz leave_request] failed for", recipient); }
    }
    res.status(200).json({ message: 'WhatsApp message sent successfully' });

  }
  catch (error) {
    console.error('Error sending WhatsApp message:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export const markComplete = async () => {
  try {
    // Get current Indian time
    const indianTime = moment().tz('Asia/Kolkata');
    const indianDate = indianTime.format('YYYY-MM-DD'); // Format as YYYY-MM-DD

    // Find appointments for today where `checkedOut` is true
    const checkedOutAppointments = await prisma.appointment.findMany({
      where: {
        date: indianDate, // Appointments for today
        checkedOut: true, // Only checked out appointments
        status: 'confirmed'
      },
    });

    if (checkedOutAppointments.length === 0) {
      console.log('No appointments found for today with checkedOut: true');
      // res.status(200).json({ message: 'No appointments to process' });
      return;
    }

    // Update the status of these appointments to "Complete"
    await Promise.all(
      checkedOutAppointments.map(async (appointment) => {
        await prisma.appointment.update({
          where: { id: appointment.id },
          data: { status: 'completed' },
        });
        await prisma.bookedSlot.updateMany({
          where: {
            doctorId: appointment.doctorId, // Match doctor ID
            date: appointment.date, // Match appointment date
            time: appointment.time, // Match appointment time
          },
          data: { complete: true }, // Mark as complete
        });
        console.log(`Marked appointment ${appointment.id} as Complete`);

        await recordAppointmentEventSystem({
          appointmentId: appointment.id,
          eventType: 'COMPLETED',
          from: slotSnapshot(appointment),
          to: { ...slotSnapshot(appointment), status: 'completed' },
          subject: subjectSnapshot(appointment),
          source: 'cron:mark-complete',
        });

        // Send WhatsApp message
        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          'Content-Type': 'application/json',
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

        // ===== GoBuzz (thank_you_new) =====
        const whatsappPayload = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(appointment.phoneNumber), type: "template",
          template: { name: "thank_you_new", language: { code: "en" }, components: [{ type: "body", parameters: [] }] },
        };

        try {
          await sendGoBuzzMessage(whatsappPayload);
          console.log('WhatsApp message sent successfully to', appointment.phoneNumber);

          // // If WhatsApp message is successful, send SMS
          const apiKey = process.env.SMS_API_KEY;
          const apiUrl = process.env.SMS_API_URL;
          const sender = process.env.SMS_SENDER;
          const successMessage = `Thank you for visiting Rashtrotthana Hospital! We appreciate your trust in us. Please contact 080 6923 9999 for further assistance. Wishing you good health! Regards, Team Rashtrotthana`;
          const dltTemplateIdForDoctor = process.env.SMS_DLT_TE_ID_FOR_COMPLETE;

          const smsUrl = `${apiUrl}/${sender}/${appointment.phoneNumber}/${encodeURIComponent(
            successMessage
          )}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForDoctor}`;

          const smsResponse = await axios.get(smsUrl);
          console.log('SMS sent successfully to', appointment.phoneNumber, smsResponse.data);
        } catch (error) {
          console.error(
            'Failed to send WhatsApp or SMS:',
            (error as any).response ? (error as any).response.data : (error as any).message
          );
        }
      })
    );

    // res.status(200).json({ message: 'Appointments marked as complete and notifications sent' });
  } catch (error) {
    console.error('Error marking complete:', error);
    // res.status(500).json({ error: 'Internal server error' });
  }
};

export const markCompleteRadio = async () => {
  try {
    // Get current Indian time
    const indianTime = moment().tz('Asia/Kolkata');
    const indianDate = indianTime.format('YYYY-MM-DD'); // Format as YYYY-MM-DD

    // Find appointments for today where `checkedOut` is true
    const checkedOutAppointments = await prisma.serviceAppointments.findMany({
      where: {
        appointmentDate: indianDate, // Appointments for today
        checkedOut: true, // Only checked out appointments
        appointmentStatus: 'confirmed'
      },
    });

    if (checkedOutAppointments.length === 0) {
      console.log('No appointments found for today with checkedOut: true');
      // res.status(200).json({ message: 'No appointments to process' });
      return;
    }

    // Update the status of these appointments to "Complete"
    await Promise.all(
      checkedOutAppointments.map(async (appointment) => {
        await prisma.serviceAppointments.update({
          where: { id: appointment.id },
          data: { appointmentStatus: 'completed' },
        });

        console.log(`Marked appointment ${appointment.id} as Complete`);

        // Send WhatsApp message
        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          'Content-Type': 'application/json',
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

        // ===== GoBuzz (thank_you_new) =====
        const whatsappPayload = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(appointment.phoneNumber), type: "template",
          template: { name: "thank_you_new", language: { code: "en" }, components: [{ type: "body", parameters: [] }] },
        };

        try {
          await sendGoBuzzMessage(whatsappPayload);
          console.log('WhatsApp message sent successfully to', appointment.phoneNumber);

          // If WhatsApp message is successful, send SMS
          const apiKey = process.env.SMS_API_KEY;
          const apiUrl = process.env.SMS_API_URL;
          const sender = process.env.SMS_SENDER;
          const successMessage = `Thank you for visiting Rashtrotthana Hospital! We appreciate your trust in us. Please contact 080 6923 9999 for further assistance. Wishing you good health! Regards, Team Rashtrotthana`;
          const dltTemplateIdForDoctor = process.env.SMS_DLT_TE_ID_FOR_COMPLETE;

          const smsUrl = `${apiUrl}/${sender}/${appointment.phoneNumber}/${encodeURIComponent(
            successMessage
          )}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForDoctor}`;

          const smsResponse = await axios.get(smsUrl);
          console.log('SMS sent successfully to', appointment.phoneNumber, smsResponse.data);
        } catch (error) {
          console.error(
            'Failed to send WhatsApp or SMS:',
            (error as any).response ? (error as any).response.data : (error as any).message
          );
        }
      })
    );

    // res.status(200).json({ message: 'Appointments marked as complete and notifications sent' });
  } catch (error) {
    console.error('Error marking complete:', error);
    // res.status(500).json({ error: 'Internal server error' });
  }
};

export const updateEstimation = async () => {
  try {
    const currentDate = new Date();

    // Step 1: Find estimations with status "pending", "approved", or "confirmed"
    const estimations = await prisma.estimationDetails.findMany({
      where: {
        statusOfEstimation: {
          in: ["pending", "approved", "confirmed", "submitted", "rejected"], // Filter by statuses
        },
      },
    });

    // Step 2: Process each estimation to calculate `ageBucketOfSurgery` and check overdue
    const updatedEstimations = await Promise.all(
      estimations.map(async (estimation) => {
        console.log(estimation.estimationCreatedTime)
        // const estimationCreatedTime = estimation.estimationCreatedTime!;
        const estimationCreatedTime = estimation.estimationCreatedTime
          ? new Date(estimation.estimationCreatedTime)
          : estimation.submittedDateAndTime
            ? new Date(estimation.submittedDateAndTime)
            : null;
        const estimatedDate = estimation.estimatedDate ? new Date(estimation.estimatedDate) : null;
        console.log(estimatedDate)
        let ageBucket: number = 0
        if (estimationCreatedTime) {
          // Calculate ageBucketOfSurgery
          ageBucket = Math.ceil(
            (currentDate.getTime() - estimationCreatedTime.getTime()) / (1000 * 60 * 60 * 24) // Days difference
          );
        }
        let updatedData: any = {
          ageBucketOfSurgery: ageBucket,
        };

        // Check if estimation is overdue
        let updatedStatus = estimation.statusOfEstimation;
        if (
          (estimatedDate && estimatedDate < currentDate) || // Condition 1: Estimated date is past today
          (estimation.estimationType !== "Maternity" && estimation.statusOfEstimation === "accepted" && ageBucket > 20) // Condition 2: Approved & 20+ days old
        ) {
          if (estimation.statusOfEstimation !== "completed" && estimation.statusOfEstimation !== "cancelled") {
            updatedStatus = "overDue";
            updatedData.statusOfEstimation = updatedStatus;
            updatedData.overDueDateAndTIme = new Date(); // Set overdue timestamp
            updatedData.messageSent = true;

            console.log(`Estimation ID: ${estimation.id} marked as Overdue`);
            const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
            const url = process.env.WHATSAPP_API_URL;
            // ===== GoBuzz (over_due_estimations) =====
            const payload = {
              messaging_product: "whatsapp", recipient_type: "individual",
              to: formatGoBuzzNumber(estimation.patientPhoneNumber), type: "template",
              template: { name: "over_due_estimations", language: { code: "en" }, components: [{ type: "body", parameters: [
                { type: "text", text: String(estimation.patientName) },
              ] }] },
            };
            const response = await sendGoBuzzMessage(payload);
          }

          // if (response.data.code === '200') {
          //   res.status(200).json({
          //     message: 'WhatsApp message sent successfully',
          //     data: response.data, // Optional: Include response data
          //   });
          // } else {
          //   return res.status(400).json({
          //     message: 'Failed to send WhatsApp message',
          //     error: response.data,
          //   });
          // }
        }
        console.log(updatedData, 'overdue')
        // Update estimation in database
        return prisma.estimationDetails.update({
          where: { id: estimation.id },
          data: updatedData
        });
      })
    );
    console.log(updatedEstimations)
    // Step 3: Respond with updated estimations
    // res.status(200).json({ success: true, data: updatedEstimations });
  }
  catch (error) {
    console.error('Error updating Estimation:', error);
    // res.status(500).json({ error: 'Internal server error' });
  }
}

// export const waitingTimeMessage = async (req: Request, res: Response) => {
//   try {
//     const { adminPhoneNumbers, doctorPhoneNumber, noOfPatients, doctorName, waitingMultiplier } = req.body;
//     console.log(doctorPhoneNumber, adminPhoneNumbers)

//     const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
//     const url = process.env.WHATSAPP_API_URL;
//     const headers = {
//       "Content-Type": "application/json",
//       apikey: process.env.WHATSAPP_AUTH_TOKEN,
//     };

//     // Ensure adminPhoneNumbers is an array
//     const maxAdminsToNotify = Math.min(waitingMultiplier, 3);  // Ensure max limit is 3
//     const adminsToNotify = adminPhoneNumbers.slice(0, maxAdminsToNotify);
//     console.log('Admins to Notify:', adminsToNotify);

//     // Send message to Admins
//     const adminPromises = adminsToNotify.map(async (adminPhoneNumber) => {
//       const adminPayload = {
//         from: fromPhoneNumber,
//         to: adminPhoneNumber,
//         type: "template",
//         message: {
//           templateid: "721975",
//           placeholders: [doctorName, noOfPatients],
//         },
//       };

//       try {
//         const response = await axios.post(url!, adminPayload, { headers });
//         console.log(`✅ Message sent to Admin: ${adminPhoneNumber}`, response.data);
//       } catch (err) {
//         console.error(`❌ Failed to send message to Admin: ${adminPhoneNumber}`, err);
//       }
//     }

//     // Send message to Doctor
//     if (doctorPhoneNumber) {
//       const doctorPayload = {
//         from: fromPhoneNumber,
//         to: doctorPhoneNumber,
//         type: "template",
//         message: {
//           templateid: "718875",
//           placeholders: [noOfPatients],
//         },
//       };

//       try {
//         const doctorResponse = await axios.post(url!, doctorPayload, { headers });
//         console.log(`✅ Message sent to Doctor: ${doctorPhoneNumber}`, doctorResponse.data);
//       } catch (err) {
//         console.error(`❌ Failed to send message to Doctor: ${doctorPhoneNumber}`, err);
//       }
//     } else {
//       console.warn("⚠️ No doctorPhoneNumber provided.");
//     }
//      res.status(200).json({
//       message: "WhatsApp messages sent successfully",
//     });

//   } catch (error) {
//     console.error("Error sending WhatsApp message:", error);
//      res.status(500).json({ error: "Internal server error" });
//   }
// };
export const waitingTimeMessage = async (adminPhoneNumbers: string[], doctorPhoneNumber: string, noOfPatients: number, doctorName: string, waitingMultiplier: number) => {
  try {
    // const { adminPhoneNumbers, doctorPhoneNumber, noOfPatients, doctorName, waitingMultiplier } = req.body;
    console.log('Doctor:', doctorPhoneNumber, 'Admins:', adminPhoneNumbers);

    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };

    // const maxAdminsToNotify = Math.min(waitingMultiplier, 3);
    // const adminsToNotify = adminPhoneNumbers.slice(0, maxAdminsToNotify);

    // ✅ Debug Logs
    console.log('🟢 Waiting Multiplier:', waitingMultiplier);
    console.log('🟢 Admin Phone Numbers:', adminPhoneNumbers);
    console.log('🟢 Admins to Notify:', adminPhoneNumbers);

    if (adminPhoneNumbers.length === 0) {
      console.warn('⚠️ No admins selected for notification. Check adminPhoneNumbers array.');
    }

    // ✅ Send messages to Admins in parallel
    const adminPromises = adminPhoneNumbers.map(async (adminPhoneNumber: any) => {
      console.log(adminPhoneNumber)
      // ===== GoBuzz (current_doctor) =====
      const adminPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(adminPhoneNumber), type: "template",
        template: { name: "current_doctor", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(noOfPatients) },
        ] }] },
      };

      console.log(`🚀 Sending message to Admin: ${adminPhoneNumber}...`);

      try {
        const response = await sendGoBuzzMessage(adminPayload);
        console.log(`✅ Message sent to Admin: ${adminPhoneNumber}`, response.data);
        return response.data;
      } catch (err) {
        console.error(`❌ Failed to send message to Admin: ${adminPhoneNumber}`, err);
        return null;
      }
    });

    // ✅ Ensure all requests complete before proceeding
    Promise.all(adminPromises)
      .then(() => console.log('✅ All Admin Messages Sent'))
      .catch((error) => console.error('❌ Error sending messages:', error));


    // ✅ Send message to Doctor
    if (doctorPhoneNumber) {
      // ===== GoBuzz (doctor_consultation) =====
      const doctorPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
        template: { name: "doctor_consultation", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(noOfPatients) },
        ] }] },
      };

      try {
        const doctorResponse = await sendGoBuzzMessage(doctorPayload);
        console.log(`✅ Message sent to Doctor: ${doctorPhoneNumber}`, doctorResponse.data);
      } catch (err: any) {
        console.error(`❌ Failed to send message to Doctor: ${doctorPhoneNumber}`, err.response?.data || err);
      }
    } else {
      console.warn("⚠️ No doctorPhoneNumber provided.");
    }

    // res.status(200).json({
    //   message: "WhatsApp messages processed successfully",
    //   adminResponses,
    // });

  } catch (error) {
    console.error("❌ Error sending WhatsApp message:", error);
    // res.status(500).json({ error: "Internal server error" });
  }
};


export const loginRemainder = async (req: Request, res: Response) => {
  try {
    const { doctorPhoneNumber, noOfPatients, doctorName, doctorId } = req.body;


    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };
    const doctorPayload = {
      from: fromPhoneNumber,
      to: doctorPhoneNumber,
      type: "template",
      message: {
        templateid: "751415",  // Ensure this template ID is valid for Doctors
        placeholders: [doctorName, noOfPatients],
      },
    };

    try {
      const doctorResponse = await axios.post(url!, doctorPayload, { headers });
      console.log(`✅ Message sent to Doctor: ${doctorPhoneNumber}`, doctorResponse.data);
      messageSent(doctorId)
    } catch (err: any) {
      console.error(`❌ Failed to send message to Doctor: ${doctorPhoneNumber}`, err.response?.data || err);
    }

  } catch (error) {
    console.error("❌ Error sending WhatsApp message:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export const adminDoctorLateLogin = async (req: Request, res: Response) => {
  try {
    const { adminPhoneNumber, noOfPatients, doctorName, doctorId } = req.body;


    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL_BULK;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };
    // ===== GoBuzz (current_doctor) =====
    const doctorPayload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(adminPhoneNumber), type: "template",
      template: { name: "current_doctor", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(noOfPatients) },
      ] }] },
    };

    try {
      const doctorResponse = await sendGoBuzzMessage(doctorPayload);
      console.log(`✅ Message sent to Doctor: ${adminPhoneNumber}`, doctorResponse.data);
      adminAlertSent(doctorId)
    } catch (err: any) {
      console.error(`❌ Failed to send message to Doctor: ${adminPhoneNumber}`, err.response?.data || err);
    }

  } catch (error) {
    console.error("❌ Error sending WhatsApp message:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

export const individualComplete = async (req: Request, res: Response) => {
  try {
    const appointment = req.body;
    console.log(appointment)
    // Get current Indian time
    const indianTime = moment().tz('Asia/Kolkata');
    const indianDate = indianTime.format('YYYY-MM-DD'); // Format as YYYY-MM-DD

    // Find appointments for today where `checkedOut` is true
    const checkedOutAppointments = Array.isArray(appointment) ? appointment : [appointment];

    if (checkedOutAppointments.length === 0) {
      console.log('No appointments found for today with checkedOut: true');
      res.status(200).json({ message: 'No appointments to process' });
      return;
    }

    // Update the status of these appointments to "Complete"
    await Promise.all(
      checkedOutAppointments.map(async (appointment: any) => {
        await prisma.appointment.update({
          where: { id: appointment.id },
          data: { status: 'completed' },
        });
        await prisma.bookedSlot.updateMany({
          where: {
            doctorId: appointment.doctorId, // Match doctor ID
            date: appointment.date, // Match appointment date
            time: appointment.time, // Match appointment time
          },
          data: { complete: true }, // Mark as complete
        });
        console.log(`Marked appointment ${appointment.id} as Complete`);

        await recordAppointmentEvent(req, {
          appointmentId: appointment.id,
          eventType: 'COMPLETED',
          from: slotSnapshot(appointment),
          to: { ...slotSnapshot(appointment), status: 'completed' },
          subject: subjectSnapshot(appointment),
          source: 'admin-panel',
        });

        // Send WhatsApp message
        const url = process.env.WHATSAPP_API_URL;
        const headers = {
          'Content-Type': 'application/json',
          apikey: process.env.WHATSAPP_AUTH_TOKEN,
        };
        const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

        // ===== GoBuzz (thank_you_new) =====
        const whatsappPayload = {
          messaging_product: "whatsapp", recipient_type: "individual",
          to: formatGoBuzzNumber(appointment.phoneNumber), type: "template",
          template: { name: "thank_you_new", language: { code: "en" }, components: [{ type: "body", parameters: [] }] },
        };

        try {
          await sendGoBuzzMessage(whatsappPayload);
          console.log('WhatsApp message sent successfully to', appointment.phoneNumber);

          // If WhatsApp message is successful, send SMS
          const apiKey = process.env.SMS_API_KEY;
          const apiUrl = process.env.SMS_API_URL;
          const sender = process.env.SMS_SENDER;
          const successMessage = `Thank you for visiting Rashtrotthana Hospital! We appreciate your trust in us. Please contact 080 6923 9999 for further assistance. Wishing you good health! Regards, Team Rashtrotthana`;
          const dltTemplateIdForDoctor = process.env.SMS_DLT_TE_ID_FOR_COMPLETE;

          const smsUrl = `${apiUrl}/${sender}/${appointment.phoneNumber}/${encodeURIComponent(
            successMessage
          )}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForDoctor}`;

          const smsResponse = await axios.get(smsUrl);
          console.log('SMS sent successfully to', appointment.phoneNumber, smsResponse.data);
        } catch (error) {
          console.error(
            'Failed to send WhatsApp or SMS:',
            (error as any).response ? (error as any).response.data : (error as any).message
          );
        }
      })
    );

    res.status(200).json({ message: 'Appointments marked as complete and notifications sent' });
  } catch (error) {
    console.error('Error marking complete:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};
// const cancelExpiredAppointments = async () => {
//   try {
//     // Get current time in IST
//     const currentTimeIST = moment().tz("Asia/Kolkata");
//     console.log("⏰ Current IST Time:", currentTimeIST.format("YYYY-MM-DD HH:mm:ss"));

//     // Fetch expired appointments (Older than 30 mins)
//     const expiredAppointments = await prisma.appointment.findMany({
//       where: {
//         checkedIn: false,
//         checkedOut: false,
//         status: 'confirmed',
//         date: currentTimeIST.format("YYYY-MM-DD"), // Get only today's date
//         time: {
//           lt: currentTimeIST.subtract(30, "minutes").format("HH:mm:ss"), // Subtract 30 mins
//         },
//       },
//     });

//     if (expiredAppointments.length === 0) {
//       console.log("✅ No expired appointments to cancel.");
//       return;
//     }

//     console.log(`⚠️ Found ${expiredAppointments.length} expired appointments. Canceling...`);

//     // Cancel appointments
//     await prisma.appointment.updateMany({
//       where: {
//         id: {
//           in: expiredAppointments.map((appt) => appt.id),
//         },
//       },
//       data: {
//         status: 'cancelled',
//       },
//     });

//     console.log("✅ Expired appointments canceled successfully.");
//   } catch (error) {
//     console.error("❌ Error canceling expired appointments:", error);
//   }
// };

export const cancelExpiredAppointments = async () => {

  // Get current time in IST
  const currentTimeIST = moment().tz("Asia/Kolkata");
  console.log("⏰ Current IST Time:", currentTimeIST.format("YYYY-MM-DD HH:mm:ss"));

  // **Step 1: Fetch Expired Appointments (slot time older than 3 hrs, not checked in)**
  const expiredAppointments = await prisma.appointment.findMany({
    where: {
      checkedIn: false,
      checkedOut: false,
      status: 'confirmed',
      date: currentTimeIST.format("YYYY-MM-DD"), // Only today's date
    },
    include: { doctor: true }, // Fetch doctor details
  });
  // const thresholdTime = currentTimeIST.subtract(30, "minutes").format("HH:mm:ss");
  // const currentTimeIST = moment().tz("Asia/Kolkata"); // Get current IST time
  const thresholdTime = moment().tz("Asia/Kolkata").subtract(3, "hours"); // Cancel if the slot time was more than 3 hours ago

  const filteredAppointments = expiredAppointments.filter((appt) => {
    // Ensure appointment date and time are correctly parsed together
    const appointmentTime = moment.tz(`${appt.date} ${appt.time}`, "YYYY-MM-DD hh:mm A", "Asia/Kolkata");

    console.log(`📅 Appointment Time: ${appointmentTime.format("YYYY-MM-DD hh:mm A")}`);
    console.log(`⏳ Threshold Time: ${thresholdTime.format("YYYY-MM-DD hh:mm A")}`);
    console.log(`🕒 Current Time: ${currentTimeIST.format("YYYY-MM-DD hh:mm A")}`);

    // Only cancel if the appointment time is *before* the threshold and is still today's appointment
    return appointmentTime.isBefore(thresholdTime) && appointmentTime.isSame(currentTimeIST, "day");
  });

  console.log(filteredAppointments)

  if (filteredAppointments.length === 0) {
    console.log("✅ No expired appointments to cancel.");
    return;
  }

  console.log(`⚠️ Found ${filteredAppointments.length} expired appointments. Cancelling...`);

  const whatsappUrl = process.env.WHATSAPP_API_URL;
  const smsApiKey = process.env.SMS_API_KEY;
  const smsApiUrl = process.env.SMS_API_URL;
  const smsSender = process.env.SMS_SENDER;
  const smsDltEntityId = process.env.DLT_ENTITY_ID;
  const smsPatientTemplateId = process.env.SMS_DLT_TE_ID_FOR_PATIENT;
  const smsDoctorTemplateId = process.env.SMS_DLT_TE_ID_FOR_DOCTOR;

  const headers = {
    "Content-Type": "application/json",
    apikey: process.env.WHATSAPP_AUTH_TOKEN,
  };
  const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

  const cancelPromises = filteredAppointments.map(async (appointment) => {
    const { id, doctorId, date, time, phoneNumber, patientName, doctor } = appointment;

    // **Step 2: Delete Booked Slot** — scoped to this appointment's own hold,
    // so an auto-cancel can't free a slot another patient still holds.
    await prisma.bookedSlot.deleteMany({
      where: {
        doctorId, date, time,
        OR: [{ appointmentId: id }, { appointmentId: null }],
      },
    });
    console.log(`🗑️ Deleted booked slot for Doctor ID: ${doctorId}, Date: ${date}, Time: ${time}`);

    // **Step 3: Update Appointment Status to "Cancelled"**
    await prisma.appointment.update({
      where: { id },
      data: { status: "cancelled" },
    });
    console.log(`❌ Updated appointment status to cancelled for Appointment ID: ${id}`);

    // Lifecycle trail — this is the one cancel path with no human behind it,
    // so the source string is what tells a no-show auto-cancel apart from a
    // front-desk cancel in the reschedule report.
    await recordAppointmentEventSystem({
      appointmentId: id,
      eventType: 'CANCELLED',
      from: slotSnapshot(appointment),
      to: { ...slotSnapshot(appointment), status: 'cancelled' },
      subject: subjectSnapshot(appointment),
      source: 'cron:expired-3h',
      reason: 'Auto-cancelled: not checked in more than 3 hours after slot time',
    });

    // **Step 4: Send WhatsApp message to Patient**
    if (phoneNumber) {
      // ===== GoBuzz (patient_cancel_message) =====
      const patientMessagePayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(phoneNumber), type: "template",
        template: { name: "patient_cancel_message", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(patientName) },
          { type: "text", text: String(doctor?.name ?? "") },
          { type: "text", text: String(time) },
          { type: "text", text: formatDateYear(new Date(date)) },
        ] }] },
      };

      try {
        const patientResponse = await sendGoBuzzMessage(patientMessagePayload);
        console.log(
          patientResponse.data.code === "200"
            ? `✅ WhatsApp message sent successfully to Patient: ${phoneNumber}`
            : `⚠️ Failed to send WhatsApp message to Patient: ${phoneNumber}`,
          patientResponse.data
        );
      } catch (error) {
        console.error("❌ Error sending WhatsApp message to Patient:", error);
      }
    }

    // **Step 5: Send WhatsApp message to Doctor**
    if (doctor?.phone_number) {
      // ===== GoBuzz (doctor_appt_status) =====
      const doctorMessagePayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(doctor.phone_number), type: "template",
        template: { name: "doctor_appt_status", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctor.name) },
          { type: "text", text: "cancelled" },
          { type: "text", text: String(patientName) },
          { type: "text", text: formatDateYear(new Date(date)) },
          { type: "text", text: String(time) },
        ] }] },
      };

      try {
        const doctorResponse = await sendGoBuzzMessage(doctorMessagePayload);
        console.log(
          doctorResponse.data.code === "200"
            ? `✅ WhatsApp message sent successfully to Doctor: ${doctor.phone_number}`
            : `⚠️ Failed to send WhatsApp message to Doctor: ${doctor.phone_number}`,
          doctorResponse.data
        );
      } catch (error) {
        console.error("❌ Error sending WhatsApp message to Doctor:", error);
      }
    }
    const status = 'cancelled'
    // **Step 6: Send SMS to Patient**
    if (phoneNumber) {
      const patientMessage = `Hello ${patientName}, your appointment with ${doctor?.name} is ${status} on ${formatDateYear(new Date(date))} at ${time}. For any questions, contact 080 6923 9999. hank You! Regards, Rashtrotthana Team`;
      const smsUrlPatient = `${smsApiUrl}/${smsSender}/${phoneNumber}/${encodeURIComponent(patientMessage)}/TXT?apikey=${smsApiKey}&dltentityid=${smsDltEntityId}&dlttempid=${smsPatientTemplateId}`;

      try {
        const smsResponsePatient = await axios.get(smsUrlPatient);
        console.log(`📩 SMS sent successfully to Patient: ${phoneNumber}`, smsResponsePatient.data);
      } catch (error) {
        console.error(`❌ Error sending SMS to Patient: ${phoneNumber}`, error);
      }
    }

    // **Step 7: Send SMS to Doctor**
    if (doctor?.phone_number) {
      const doctorMessage = `Hi ${doctor.name}, you have a ${status} appointment with ${patientName} on ${formatDateYear(new Date(date))} at ${time}. For any questions, please contact 8904943673. Thank You! Regards, Rashtrotthana Team`;
      const smsUrlDoctor = `${smsApiUrl}/${smsSender}/${doctor.phone_number}/${encodeURIComponent(doctorMessage)}/TXT?apikey=${smsApiKey}&dltentityid=${smsDltEntityId}&dlttempid=${smsDoctorTemplateId}`;

      try {
        const smsResponseDoctor = await axios.get(smsUrlDoctor);
        console.log(`📩 SMS sent successfully to Doctor: ${doctor.phone_number}`, smsResponseDoctor.data);
      } catch (error) {
        console.error(`❌ Error sending SMS to Doctor: ${doctor.phone_number}`, error);
      }
    }

    // **Step 8: Insert into `unavailableSlot` table**
    // await prisma.unavailableSlot.create({
    //   data: {
    //     doctorId: Number(doctorId),
    //     date: date,
    //     time: time,
    //   },
    // });

    // console.log(`📌 Slot added to unavailableSlot for Doctor ID: ${doctorId}, Date: ${date}, Time: ${time}`);

    return id; // Return the appointment ID after processing
  });

  // Wait for all updates to complete
  await Promise.all(cancelPromises);

  console.log("✅ All expired appointments cancelled successfully.");

};

// Schedule the cron job every 5 minutes


export const doctorAvailability = async (req: Request, res: Response) => {
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // await cancelExpiredAppointments();
    await checkDoctorAvailability();

    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Hourly task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}

async function checkDoctorAvailability() {
  console.log("⏳ Running Doctor Availability Check...");



  // Get all doctors
  const doctors = await prisma.doctor.findMany({
    include: {
      availability: {
        where: {
          OR: [
            {
              updatedAt: null, // Include availability where updatedAt is null (for older records)
            },
            {
              updatedAt: {
                lte: new Date(), // Get availability updated on or before the requested date
              },
            },
          ],
        },
        orderBy: {
          updatedAt: 'desc', // For today, get the most recent past availability, for future use the latest, otherwise ascending for past dates
          // updatedAt: isToday || isFuture ? 'desc' : 'asc',
        },
      }, unavailableDates: true
    },
  });

  // console.log(doctors)

  for (const doctor of doctors) {
    if (!doctor || !doctor.availability || doctor.userId === null || doctor.doctorType === 'Visiting Consultant') {
      continue; // Skip invalid doctors
    }
    const todayDate = moment().tz("Asia/Kolkata").format("YYYY-MM-DD");
    console.log(todayDate)
    // console.log(doctor)
    // ✅ Check if the doctor is unavailable today
    const isUnavailableToday = doctor.unavailableDates.some((unavailableDate) =>
      moment(unavailableDate.date).tz("Asia/Kolkata").format("YYYY-MM-DD") === todayDate
    );
    // console.log(isUnavailableToday)
    if (isUnavailableToday) {
      console.log(`🚫 Dr. ${doctor.name} is unavailable today.`);
      continue; // Skip processing for this doctor
    }


    const allUpdatedAtNull = doctor.availability.every((avail: any) => !avail.updatedAt);
    // console.log(allUpdatedAtNull)

    // Step 2: Calculate the latest timestamp if any `updatedAt` is not null
    let latestTimestamp: string | null = null;
    if (!allUpdatedAtNull) {
      const maxTimestamp = doctor.availability
        .filter((avail: any) => avail.updatedAt) // Filter entries with non-null `updatedAt`
        .map((avail: any) => new Date(avail.updatedAt).getTime()) // Convert to timestamp
        .reduce((max: any, curr: any) => Math.max(max, curr), 0); // Find the max timestamp

      // Convert the max timestamp back to an ISO string
      latestTimestamp = new Date(maxTimestamp).toISOString();
      console.log(latestTimestamp, 'latest')
    }

    const latestAvailability = allUpdatedAtNull
      ? doctor.availability // If all are null, consider all availability as the latest
      : doctor.availability.filter((avail: any) => {
        // console.log("🔍 Checking Availability:", avail.updatedAt, "===", latestTimestamp);
        return new Date(avail.updatedAt).toISOString() === latestTimestamp;
      });

    const today = new Date().toLocaleString('en-us', { weekday: 'short' }).toLowerCase();
    const todayAvailability = latestAvailability.find((avail: any) => avail.day.toLowerCase() === today);

    if (!todayAvailability || !todayAvailability.availableFrom) {
      // console.log('skip')
      continue; // Skip if doctor is not available today
    }
    // ✅ Get first available slot time
    const firstSlot = todayAvailability?.availableFrom.split(',')[0].trim();
    const firstAvailableTime = firstSlot?.split("-")[0].trim();
    console.log(firstAvailableTime, 'first')
    // todayDate = moment().tz("Asia/Kolkata").format("YYYY-MM-DD"); // Get today's date

    // Convert 24-hour format (HH:mm) to 12-hour format (hh:mm A)
    const formattedTime = moment(firstAvailableTime, "HH:mm").format("hh:mm A");

    // Construct availableTime in Asia/Kolkata timezone
    const availableTime = moment.tz(`${todayDate} ${formattedTime}`, "YYYY-MM-DD hh:mm A", "Asia/Kolkata");

    // Get current IST time
    const currentTime = moment().tz("Asia/Kolkata");

    // // Compare only the minute-level precision
    // if (currentTime.isSame(availableTime, 'minute')) {
    //   console.log("🔔 Notification Triggered! It's time.");
    // } else {
    //   console.log("⏳ Not yet time for notification.");
    // }

    // const availableTime = moment.tz(`${todayDate} ${firstAvailableTime}`, "YYYY-MM-DD hh:mm A", "Asia/Kolkata");
    console.log(availableTime, doctor.id)

    // ✅ Fetch doctor's appointments
    const appointments = await prisma.appointment.findMany({
      where: { doctorId: doctor.id, date: todayDate, status: "confirmed", checkedIn: true },
    });
    console.log(appointments)

    // ✅ If appointments exist, check doctor's login status
    // if (appointments.length > 0) {
    const user = await prisma.user.findUnique({ where: { id: doctor.userId } });

    if (user && user.loggedInDate === todayDate) {
      console.log(`✅ Dr. ${doctor.name} is already logged in.`);
      continue;
    }

    // ⛔ DISABLED — doctor login-reminder WhatsApp (login_remainder / admin_consult_new).
    // Paused on request; uncomment this block to resume.
    // // ✅ Send a login reminder 5 minutes before shift
    // const notificationTime = availableTime.clone().subtract(5, "minutes");
    // // const todayDate = moment().tz("Asia/Kolkata").format("YYYY-MM-DD");
    // if (currentTime.isSame(availableTime, 'minute')) {
    //   const sentAlert = await prisma.sentMessage.findFirst({
    //     where: {
    //       doctorId: doctor.id,
    //       alertType: "lateLogin",
    //       sentAt: {
    //         gte: moment().tz("Asia/Kolkata").startOf("day").toISOString(),  // ✅ Reset every day
    //         lte: moment().tz("Asia/Kolkata").toISOString(),  // ✅ Only check today
    //       },
    //     },
    //   });
    //
    //   if (!sentAlert) {
    //     console.warn(`🚨 Sending login reminder to Dr. ${doctor.name}...`);
    //
    //     await sendMessageToDoctor(doctor.phone_number, appointments.length, appointments[0].time, doctor.name, doctor.id);
    //   } else {
    //     console.log(`🚫 WhatsApp alert already sent to Dr. ${doctor.name}, skipping.`);
    //   }
    // }


    // ⛔ DISABLED — "first checked-in patient waiting >10 min past shift start" admin
    // WhatsApp alert. Paused on request; uncomment this block to resume.
    // // ✅ Check waiting time for first appointment
    // if (appointments.length > 0) {
    //   const firstAppointment = appointments[0];
    //   console.log(firstAppointment)
    //
    //
    //   // Old hardcoded recipients (kept for reference / seeding into DB):
    //   // const adminPhoneNumbers = ["919880544866", "916364833988"];
    //   const adminPhoneNumbers = await getRecipientPhones('whatsapp_admin'); // DB-managed recipients
    //
    //   const now = moment().tz("Asia/Kolkata").toDate();
    //
    //   const thresholdTime = moment(availableTime).add(10, "minutes"); // Keeps thresholdTime as Moment
    //
    //   if (!firstAppointment.checkedOut && now.getTime() > thresholdTime.toDate().getTime()) {
    //     console.warn(`⏳ Alert: First checked-in patient for Dr. ${doctor.name} has exceeded waiting time!`);
    //     await sendAdminAlertMessage(adminPhoneNumbers, appointments.length, doctor.name, doctor.id);
    //   }
    //
    // }
  }

  console.log("✅ Doctor Availability Check Completed.");
}


const sendMessageToDoctor = async (doctorPhoneNumber: string, noOfPatients: number, time: string, doctorName: string, doctorId: number) => {
  try {
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };
    let doctorPayload = {}
    if (noOfPatients > 0) {
      // ===== GoBuzz (admin_consult_new) =====
      doctorPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
        template: { name: "admin_consult_new", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(noOfPatients) },
          { type: "text", text: String(time) },
        ] }] },
      };
    } else {
      // ===== GoBuzz (login_remainder) =====
      doctorPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
        template: { name: "login_remainder", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctorName) },
        ] }] },
      };
    }

    const doctorResponse = await sendGoBuzzMessage(doctorPayload);
    console.log(`✅ Message sent to Doctor: ${doctorPhoneNumber}`, doctorResponse.data);

    // ✅ Log the message as sent
    await prisma.sentMessage.create({
      data: { doctorId, alertType: "lateLogin", sentAt: new Date() },
    });

  } catch (err: any) {
    console.error(`❌ Failed to send message to Doctor: ${doctorPhoneNumber}`, err.response?.data || err);
  }
};
const sendAdminAlertMessage = async (adminPhoneNumbers: string[], noOfPatients: number, doctorName: string, doctorId: number) => {
  try {
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL_BULK;
    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };

    // ===== GoBuzz (doctor_not_start_new) — single-recipient, loop over admins =====
    const adminList = Array.isArray(adminPhoneNumbers) ? adminPhoneNumbers : [adminPhoneNumbers];
    for (const recipient of adminList) {
      const adminPayload = {
        messaging_product: "whatsapp", recipient_type: "individual",
        to: formatGoBuzzNumber(recipient), type: "template",
        template: { name: "doctor_not_start_new", language: { code: "en" }, components: [{ type: "body", parameters: [
          { type: "text", text: String(doctorName) },
          { type: "text", text: String(noOfPatients) },
        ] }] },
      };
      try { await sendGoBuzzMessage(adminPayload); } catch (e) { console.error("[GoBuzz doctor_not_start_new] failed for", recipient); }
    }
    console.log(`✅ Admin Alert Sent: ${adminPhoneNumbers}`);

    // ✅ Log the message as sent
    await prisma.sentMessage.create({
      data: { doctorId, alertType: "adminAlert", sentAt: new Date() },
    });

  } catch (err: any) {
    console.error(`❌ Failed to send message to Admins: ${adminPhoneNumbers}`, err.response?.data || err);
  }
};
async function checkPatientWaitingTime() {
  console.log("⏳ Running Patient Waiting Time Check...");

  // Runs every 2 minutes, so load only what the check reads: narrow columns,
  // only TODAY's unavailable dates, and today's checked-in appointments for all
  // doctors in one query (was one query per doctor plus an unused user lookup).
  const todayDate = moment().tz("Asia/Kolkata").format("YYYY-MM-DD");
  const dayStart = moment.tz(todayDate, "YYYY-MM-DD", "Asia/Kolkata").startOf("day").toDate();
  const dayEnd = moment.tz(todayDate, "YYYY-MM-DD", "Asia/Kolkata").endOf("day").toDate();

  const doctors = await prisma.doctor.findMany({
    where: { userId: { not: null } },
    select: {
      id: true,
      userId: true,
      doctorType: true,
      name: true,
      availability: {
        where: {
          OR: [
            {
              updatedAt: null, // Include availability where updatedAt is null (for older records)
            },
            {
              updatedAt: {
                lte: new Date(), // Get availability updated on or before the requested date
              },
            },
          ],
        },
        orderBy: {
          updatedAt: 'desc', // For today, get the most recent past availability, for future use the latest, otherwise ascending for past dates
          // updatedAt: isToday || isFuture ? 'desc' : 'asc',
        },
        select: { updatedAt: true, day: true, availableFrom: true, slotDuration: true },
      },
      // Only today's entries matter (same IST-day test as before, done in SQL).
      unavailableDates: { where: { date: { gte: dayStart, lte: dayEnd } }, select: { id: true } },
    },
  });

  const todaysAppointments = await prisma.appointment.findMany({
    where: { date: todayDate, status: "confirmed", checkedIn: true, doctorId: { in: doctors.map((d) => d.id) } },
    select: {
      id: true, doctorId: true, doctorName: true, patientName: true, time: true,
      checkedIn: true, checkedOut: true, checkedOutTime: true, endConsultationTime: true, extraWaitingTime: true,
    },
  });
  const appointmentsByDoctor = new Map<number, typeof todaysAppointments>();
  for (const appt of todaysAppointments) {
    if (appt.doctorId == null) continue;
    const list = appointmentsByDoctor.get(appt.doctorId) ?? [];
    list.push(appt);
    appointmentsByDoctor.set(appt.doctorId, list);
  }

  for (const doctor of doctors) {
    if (!doctor || !doctor.availability || doctor.userId === null || doctor.doctorType === 'Visiting Consultant') {
      continue; // Skip invalid doctors
    }
    // ✅ Skip the doctor if they are unavailable today
    if (doctor.unavailableDates.length > 0) {
      continue;
    }


    const allUpdatedAtNull = doctor.availability.every((avail: any) => !avail.updatedAt);
    // console.log(allUpdatedAtNull)

    // Step 2: Calculate the latest timestamp if any `updatedAt` is not null
    let latestTimestamp: string | null = null;
    if (!allUpdatedAtNull) {
      const maxTimestamp = doctor.availability
        .filter((avail: any) => avail.updatedAt) // Filter entries with non-null `updatedAt`
        .map((avail: any) => new Date(avail.updatedAt).getTime()) // Convert to timestamp
        .reduce((max: any, curr: any) => Math.max(max, curr), 0); // Find the max timestamp

      // Convert the max timestamp back to an ISO string
      latestTimestamp = new Date(maxTimestamp).toISOString();
      // console.log(latestTimestamp, 'latest')
    }

    const latestAvailability = allUpdatedAtNull
      ? doctor.availability // If all are null, consider all availability as the latest
      : doctor.availability.filter((avail: any) => {
        // console.log("🔍 Checking Availability:", avail.updatedAt, "===", latestTimestamp);
        return new Date(avail.updatedAt).toISOString() === latestTimestamp;
      });

    const today = new Date().toLocaleString('en-us', { weekday: 'short' }).toLowerCase();
    const todayAvailability = latestAvailability.find((avail: any) => avail.day.toLowerCase() === today);

    if (!todayAvailability || !todayAvailability.availableFrom) {
      continue; // Skip if doctor is not available today
    }

    // ✅ Doctor's checked-in appointments today (loaded once above for all doctors)
    const appointments = appointmentsByDoctor.get(doctor.id) ?? [];

    // if (user && user.loggedInDate !== todayDate) {
    //   console.log(`✅ Dr. ${doctor.name} is not logged in.`);
    //   continue;
    // }
    // ✅ Check waiting time for first appointment
    if (appointments.length > 0) {
      const pendingAppointments = appointments.filter(
        (appt) => appt.checkedIn === true && appt.checkedOut === false
      );

      const pendingCount = pendingAppointments.length;

      // Step 2: Find the ongoing consultation
      const ongoingAppointment = appointments.find(
        (appt) => appt.checkedOut === true && appt.endConsultationTime === null
      );

      if (!ongoingAppointment) {
        continue;
      }

      // Extract appointment details
      const { checkedOutTime, doctorId, doctorName, patientName } = ongoingAppointment;
      const slotDuration = todayAvailability?.slotDuration ?? 20; // Default slot duration of 15 mins
      if (!checkedOutTime) {
        continue
      }
      // Step 3: Calculate elapsed waiting time
      const checkedOutTimestamp = new Date(checkedOutTime)!.getTime();
      const currentTime = new Date().getTime();
      const elapsedMinutes = Math.floor((currentTime - checkedOutTimestamp) / 60000);

      // Step 4: Define alert thresholds
      const firstThreshold = slotDuration + 10; // Alert at slot duration + 10 mins
      const repeatThreshold = 5; // Repeat alerts every 5 mins
      const waitingMultiplier = Math.floor((elapsedMinutes - firstThreshold) / repeatThreshold) + 1;

      const sortedPendingAppointments = pendingAppointments.sort((a, b) => {
        return parseTimeToMinutes(a.time) - parseTimeToMinutes(b.time);
      });

      // Step 6: Select the next patient in line based on time
      const nextAppointment = sortedPendingAppointments.length > 0 ? sortedPendingAppointments[0] : null;

      if (!nextAppointment) {
        continue;
      }

      // Step 5: Trigger alert if time exceeds threshold
      if (elapsedMinutes >= firstThreshold && (elapsedMinutes - firstThreshold) % repeatThreshold === 0) {
        console.warn(`⚠️ Alert: ${patientName} under Dr. ${doctorName} has exceeded waiting time by ${elapsedMinutes - slotDuration} mins!`);



        if (nextAppointment) {
          nextAppointment.extraWaitingTime = elapsedMinutes - slotDuration;
          const extraWaitingTime = nextAppointment.extraWaitingTime;


          await prisma.appointment.update({
            where: { id: nextAppointment.id },
            data: { extraWaitingTime: nextAppointment.extraWaitingTime },
          });



          // ⛔ DISABLED — consultation-overrun WhatsApp alert to admins + doctor.
          // Paused on request; uncomment to resume. extraWaitingTime above is still
          // written to the appointment, so the UI keeps showing the overrun.
          // // Step 7: Send WhatsApp notifications to Admins & Doctor
          // // Old hardcoded recipients (kept for reference / seeding into DB):
          // // const adminPhoneNumbers = ["919880544866", "916364833988"];
          // const adminPhoneNumbers = await getRecipientPhones('whatsapp_admin'); // DB-managed recipients
          // const adminsToSend = Array.isArray(adminPhoneNumbers)
          //   ? adminPhoneNumbers.slice(0, waitingMultiplier) // Send message to more admins based on waiting multiplier
          //   : [];
          //
          //
          // await waitingTimeMessage(
          //   adminsToSend,
          //   doctor.phone_number,
          //   pendingCount,
          //   doctorName,
          //   waitingMultiplier, // Include waiting multiplier in the alert
          // )

        }
      }
    }
  }


}
export const scheduleForWaiting = async (req: Request, res: Response) => {
  try {
    // Get the current time in Indian Standard Time (IST)
    const currentIST = moment().tz('Asia/Kolkata');

    // Log the current IST time
    console.log(`Cloud Scheduler task triggered at (IST): ${currentIST.format('YYYY-MM-DD HH:mm:ss')}`);

    // await checkPatientWaitingTime();
    await updateDoctorAssignments();

    // Send a response back to Cloud Scheduler
    res.status(200).json({ message: 'Minute task executed successfully', time: currentIST.format('YYYY-MM-DD HH:mm:ss') });
  } catch (error) {
    console.error('Error executing hourly task:', error);
    res.status(500).json({ error: 'An error occurred while executing the hourly task' });
  }
}
// cron.schedule("* * * * *", checkPatientWaitingTime);
function parseTimeToMinutes(time: string): number {
  const [hours, minutesPart] = time.split(':');
  const minutes = parseInt(minutesPart.slice(0, 2), 10); // Extract the numeric minutes
  const isPM = time.toLowerCase().includes('pm');

  let hoursInMinutes = parseInt(hours, 10) * 60;
  if (isPM && parseInt(hours, 10) !== 12) {
    hoursInMinutes += 12 * 60; // Add 12 hours for PM times
  } else if (!isPM && parseInt(hours, 10) === 12) {
    hoursInMinutes -= 12 * 60; // Subtract 12 hours for 12 AM
  }

  return hoursInMinutes + minutes;
}

// Serialize all assignment rebuilds (per-minute cron + on-demand arrival marks)
// onto one queue so two runs never interleave their deleteMany/create and
// create duplicate DoctorAssignment rows (the table has no unique constraint).
let assignmentQueue: Promise<void> = Promise.resolve();
export function updateDoctorAssignments(): Promise<void> {
  assignmentQueue = assignmentQueue
    .then(runDoctorAssignments)
    .catch((error) => console.error('❌ Error in updateDoctorAssignments queue:', error));
  return assignmentQueue;
}

async function runDoctorAssignments() {
  const now = moment().tz("Asia/Kolkata"); // Get current time in IST
  const todayDate = now.format("YYYY-MM-DD"); // Example: '2024-03-09'
  const todayDay = now.format("ddd").toLowerCase(); // Example: 'mon', 'tue'
  const currentTimeMinutes = now.hours() * 60 + now.minutes(); // Convert current time to minutes

  // Doctors on duty: marked arrived today and not yet "End consultation".
  // Value = today-only room (null = usual room). Only these go on the TV, and
  // they stay until they end — the availability window no longer drops them.
  const activeToday = await getActiveToday();

  try {
    // ✅ Fetch all doctors with availability & unavailable dates
    const doctors = await prisma.doctor.findMany({
      where: {
        isActive: true, // Only active doctors
      },
      include: {
        availability: {
          where: {
            OR: [
              { updatedAt: null }, // Get older records if no update
              { updatedAt: { lte: new Date() } }, // Get availability updated on or before today
            ],
          },
          orderBy: { updatedAt: 'desc' }, // Get the most recent availability record
        },
        unavailableDates: true, // Fetch unavailable dates
      },
    });

    console.log(doctors)

    // ✅ Fetch all channels
    const channels = await prisma.channel.findMany();

    // for (const channel of channels) {
    //   const assignedDoctors = doctors.filter((doctor) => {
    //     // ❌ Skip invalid doctors
    //     if (!doctor || !doctor.availability || doctor.userId === null || doctor.doctorType === 'Visiting Consultant') {
    //       return false;
    //     }

    //     // ❌ Skip doctors who are unavailable today
    //     const isUnavailableToday = doctor.unavailableDates.some((unavailableDate) =>
    //       moment(unavailableDate.date).tz("Asia/Kolkata").format("YYYY-MM-DD") === todayDate
    //     );
    //     if (isUnavailableToday) {
    //       console.log(`🚫 Dr. ${doctor.name} is unavailable today.`);
    //       return false;
    //     }

    //     // ✅ Get the latest updated availability
    //     const allUpdatedAtNull = doctor.availability.every((avail: any) => !avail.updatedAt);
    //     let latestTimestamp: string | null = null;

    //     if (!allUpdatedAtNull) {
    //       latestTimestamp = new Date(
    //         Math.max(...doctor.availability.map((avail: any) => avail.updatedAt ? new Date(avail.updatedAt).getTime() : 0))
    //       ).toISOString();
    //     }

    //     const latestAvailability = allUpdatedAtNull
    //       ? doctor.availability // Use all if no updated records
    //       : doctor.availability.filter((avail: any) => new Date(avail.updatedAt).toISOString() === latestTimestamp);

    //     // ✅ Find today's availability
    //     const todayAvailability = latestAvailability.find((avail: any) => avail.day.toLowerCase() === todayDay);
    //     if (!todayAvailability || !todayAvailability.availableFrom) {
    //       return false;
    //     }
    //     // console.log(todayAvailability)
    //     const dayOfWeek = new Date().toLocaleString('en-us', { weekday: 'short' }).toLowerCase();
    //     const matchingDays = latestAvailability
    //       ?.filter((avail: any) => avail.day.toLowerCase() === dayOfWeek); // Get all matching days

    //     const availableDay = matchingDays?.length ? matchingDays[matchingDays.length - 1] : null;
    //     // ✅ Extract the start and end time of the first slot
    //     const firstSlot = availableDay?.availableFrom.split(',')[0].trim(); // e.g., "09:00-16:00"
    //     // if (firstSlot) {
    //     //   const [startAvailableTime, endAvailableTime] = firstSlot.split("-").map(t => t.trim());

    //     //   // ✅ Convert start & end time to minutes
    //     //   const startMinutes = convertTimeToMinutes(startAvailableTime);
    //     //   const endMinutes = convertTimeToMinutes(endAvailableTime);

    //     //   // ✅ Ensure doctor is assigned to the correct room & available at this time
    //     //   // return (
    //     //   //   doctor.roomNo === channel.roomNumber &&
    //     //   //   currentTimeMinutes >= startMinutes &&
    //     //   //   currentTimeMinutes <= endMinutes
    //     //   // );
    //     //   const isDoctorAvailableNow = currentTimeMinutes >= startMinutes && currentTimeMinutes <= endMinutes;

    //     //   if (!isDoctorAvailableNow) {
    //     //     console.log(`❌ Removing Dr. ${doctor.name} from Channel ${channel.name} (Room ${channel.roomNumber})`);
    //     //   }

    //     //   // ✅ Ensure doctor is assigned to the correct room & only if available at this time
    //     //   // return doctor.roomNo === channel.roomNumber && isDoctorAvailableNow;
    //     //   // ✅ Convert channel.roomNumber (comma-separated string) into an array
    //     //   const channelRooms = channel.roomNumber!.split(',').map(room => room.trim());

    //     //   // ✅ Check if the doctor's roomNo exists in this list
    //     //   const isDoctorInChannel = channelRooms.includes(doctor.roomNo!);

    //     //   if (!isDoctorInChannel) {
    //     //     console.log(`❌ Dr. ${doctor.name} is NOT assigned to Channel ${channel.name} - Room No mismatch`);
    //     //   }

    //     //   return isDoctorInChannel && isDoctorAvailableNow;

    //     // }
    //     const availableSlots = availableDay?.availableFrom.split(',').map(slot => slot.trim()); // ["09:00-16:00", "17:00-19:00"]

    //     let isDoctorAvailableNow = false;

    //     // ✅ Iterate over each slot and check if the doctor is currently available
    //     for (const slot of availableSlots!) {
    //       const [startAvailableTime, endAvailableTime] = slot.split("-").map(t => t.trim());

    //       // ✅ Convert start & end time to minutes
    //       const startMinutes = convertTimeToMinutes(startAvailableTime);
    //       const endMinutes = convertTimeToMinutes(endAvailableTime);

    //       console.log(`⏳ Checking Slot: ${slot} (Start: ${startMinutes}, End: ${endMinutes})`);

    //       // ✅ Check if current time falls within this slot
    //       if (currentTimeMinutes >= startMinutes && currentTimeMinutes <= endMinutes) {
    //         isDoctorAvailableNow = true;
    //         console.log(`✅ Doctor ${doctor.name} is available NOW in slot ${slot}`);
    //         break; // ✅ Stop checking once we find an active slot
    //       }
    //     }

    //     // ✅ Ensure doctor is assigned to the correct room
    //     const channelRooms = channel.roomNumber!.split(',').map(room => room.trim());
    //     const isDoctorInChannel = channelRooms.includes(doctor.roomNo!);

    //     if (!isDoctorInChannel) {
    //       console.log(`❌ Dr. ${doctor.name} is NOT assigned to Channel ${channel.name} - Room No mismatch`);
    //     }

    //     if (!isDoctorAvailableNow) {
    //       console.log(`❌ Removing Dr. ${doctor.name} from Channel ${channel.name} - Time Expired`);
    //     }

    //     // ✅ Doctor is assigned only if they are in the correct room & available at this time
    //     return isDoctorInChannel && isDoctorAvailableNow;


    //   });

    //   // console.log(assignedDoctors)
    //   // ✅ Remove existing doctor assignments for this channel
    //   await prisma.doctorAssignment.deleteMany({
    //     where: { channelId: channel.channelId },
    //   });

    //   // ✅ Assign the correct doctor dynamically
    //   if (assignedDoctors.length > 0) {
    //     const assignedDoctor = assignedDoctors[0];

    //     console.log(
    //       `✅ Assigning Dr. ${assignedDoctor.name} to Channel ${channel.name} (Room ${channel.roomNumber})`
    //     );

    //     await prisma.doctorAssignment.create({
    //       data: {
    //         channelId: channel.channelId,
    //         doctorId: assignedDoctor.id,
    //         departmentName: assignedDoctor.departmentName,
    //       },
    //     });

    //     console.log(
    //       `🔄 Assigned Dr. ${assignedDoctor.name} to Channel ${channel.name}, Available from: ${assignedDoctor.availability[0].availableFrom} (24-hour format)`
    //     );
    //   } else {
    //     console.log(`❌ No available doctors for Channel ${channel.name} at this time.`);
    //   }
    // }
    // Track doctors already placed in a channel during this run so a doctor is
    // never assigned to more than one channel (prevents cross-channel duplicates).
    const assignedDoctorIdsThisRun = new Set<number>();

    for (const channel of channels) {
      const assignedDoctors = doctors.filter((doctor) => {
        // ❌ Skip invalid doctors
        if (!doctor || !doctor.availability || doctor.userId === null || doctor.doctorType === 'Visiting Consultant') {
          return false;
        }

        // ❌ Skip doctors already assigned to another channel in this run
        if (assignedDoctorIdsThisRun.has(doctor.id)) {
          return false;
        }

        // ❌ Skip doctors who are unavailable today
        const isUnavailableToday = doctor.unavailableDates.some((unavailableDate) =>
          moment(unavailableDate.date).tz("Asia/Kolkata").format("YYYY-MM-DD") === todayDate
        );
        if (isUnavailableToday) {
          console.log(`🚫 Dr. ${doctor.name} is unavailable today.`);
          return false;
        }

        // ✅ Get the latest updated availability
        const allUpdatedAtNull = doctor.availability.every((avail: any) => !avail.updatedAt);
        let latestTimestamp: string | null = null;

        if (!allUpdatedAtNull) {
          latestTimestamp = new Date(
            Math.max(...doctor.availability.map((avail: any) => avail.updatedAt ? new Date(avail.updatedAt).getTime() : 0))
          ).toISOString();
        }

        const latestAvailability = allUpdatedAtNull
          ? doctor.availability // Use all if no updated records
          : doctor.availability.filter((avail: any) => new Date(avail.updatedAt).toISOString() === latestTimestamp);

        // ✅ Find today's availability
        const todayAvailability = latestAvailability.find((avail: any) => avail.day.toLowerCase() === todayDay);
        if (!todayAvailability || !todayAvailability.availableFrom) {
          return false;
        }

        const availableSlots = todayAvailability?.availableFrom.split(',').map(slot => slot.trim()); // ["09:00-16:00", "17:00-19:00"]

        let isDoctorAvailableNow = false;

        // ✅ Iterate over each slot and check if the doctor is currently available
        for (const slot of availableSlots!) {
          const [startAvailableTime, endAvailableTime] = slot.split("-").map(t => t.trim());

          // ✅ Convert start & end time to minutes
          const startMinutes = convertTimeToMinutes(startAvailableTime);
          const endMinutes = convertTimeToMinutes(endAvailableTime);

          console.log(`⏳ Checking Slot: ${slot} (Start: ${startMinutes}, End: ${endMinutes})`);

          // ✅ Check if current time falls within this slot
          if (currentTimeMinutes >= startMinutes && currentTimeMinutes <= endMinutes) {
            isDoctorAvailableNow = true;
            console.log(`✅ Doctor ${doctor.name} is available NOW in slot ${slot}`);
            break; // ✅ Stop checking once we find an active slot
          }
        }

        // ✅ Ensure doctor is assigned to the correct room (guard null roomNumber/roomNo).
        // A today-only room from Mark arrived wins over the usual room.
        const doctorRoom = activeToday.get(doctor.id) || doctor.roomNo;
        const channelRooms = (channel.roomNumber || '').split(',').map(room => room.trim()).filter(Boolean);
        const isDoctorInChannel = !!doctorRoom && channelRooms.some((room) => sameRoom(room, doctorRoom));
        console.log(channelRooms, doctorRoom)

        if (!isDoctorInChannel) {
          console.log(`❌ Dr. ${doctor.name} is NOT assigned to Channel ${channel.name} - Room No mismatch`);
        }

        if (!isDoctorAvailableNow) {
          console.log(`❌ Removing Dr. ${doctor.name} from Channel ${channel.name} - Time Expired`);
        }

        // ✅ Doctor must be on duty: marked arrived today and not ended
        const onDuty = activeToday.has(doctor.id);
        console.log(`👀 Dr. ${doctor.name} on duty: ${onDuty} & in availability window: ${isDoctorAvailableNow}`);
        if (!onDuty) {
          console.log(`❌ Dr. ${doctor.name} not on duty (not arrived, or consultation ended) - skipping`);
        }

        // ✅ Assigned while in the correct room and on duty. The availability
        // window is logged only: a doctor stays until "End consultation".
        return isDoctorInChannel && onDuty;
      });

      // Reserve these doctors so later channels in this run won't take them too.
      assignedDoctors.forEach((doctor) => assignedDoctorIdsThisRun.add(doctor.id));

      // ✅ Remove existing doctor assignments for this channel
      await prisma.doctorAssignment.deleteMany({
        where: { channelId: channel.channelId },
      });

      // ✅ Assign **up to 3 doctors** dynamically
      const doctorsToAssign = assignedDoctors; // Take only the first 3 doctors

      if (doctorsToAssign.length > 0) {
        console.log(`✅ Assigning ${doctorsToAssign.length} doctors to Channel ${channel.name} (Room ${channel.roomNumber})`);

        for (const assignedDoctor of doctorsToAssign) {
          await prisma.doctorAssignment.create({
            data: {
              channelId: channel.channelId,
              doctorId: assignedDoctor.id,
              departmentName: assignedDoctor.departmentName,
            },
          });

          console.log(
            `🔄 Assigned Dr. ${assignedDoctor.name} to Channel ${channel.name}, Available Slots: ${assignedDoctor.availability[0].availableFrom}`
          );
        }
      } else {
        console.log(`❌ No available doctors for Channel ${channel.name} at this time.`);
      }
    }


    console.log("✅ Doctor assignments updated successfully!");
  } catch (error) {
    console.error("❌ Error updating doctor assignments:", error);
  }
}

// ✅ Convert HH:mm format to minutes for easy comparison
function convertTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

// ✅ Run the function every 1 minute (or use a cron job)
// setInterval(updateDoctorAssignments, 60000);


export const sendLabReportMessage = async (req: Request, res: Response) => {
  try {
    const { firstName, lastName, prefix, phoneNumber } = req.body;
    const patientName = `${prefix} ${firstName} ${lastName}`;
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;
    // ===== GoBuzz (lab_report_done) =====
    const payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(phoneNumber), type: "template",
      template: { name: "lab_report_done", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(patientName) },
      ] }] },
    };


    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN, // Replace with your actual API key
    };
    const response = await sendGoBuzzMessage(payload);
    if (response.data.code === '200') {
      res.status(200).json({
        message: 'WhatsApp message sent successfully',
        data: response.data, // Optional: Include response data
      });
    }
    else {
      res.status(500).json({
        message: 'Failed to send',
        data: response.data
      })
    }


    // Log the response
    console.log('WhatsApp message sent successfully:1', response.data);

  }
  catch (error) {
    console.error('Error sending WhatsApp message:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
export const sendRadioReportMessage = async (req: Request, res: Response) => {
  try {
    const { firstName, lastName, prefix, phoneNumber, radioServiceName } = req.body;
    const patientName = ` ${prefix} ${firstName} ${lastName}`;
    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;
    // ===== GoBuzz (radiology_report_done) =====
    const payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(phoneNumber), type: "template",
      template: { name: "radiology_report_done", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(patientName) },
        { type: "text", text: String(radioServiceName) },
      ] }] },
    };


    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN, // Replace with your actual API key
    };
    const response = await sendGoBuzzMessage(payload);
    if (response.data.code === '200') {
      res.status(200).json({
        message: 'WhatsApp message sent successfully',
        data: response.data, // Optional: Include response data
      });
    }
    else {
      res.status(500).json({
        message: 'Failed to send',
        data: response.data
      })
    }


    // Log the response
    console.log('WhatsApp message sent successfully:1', response.data);

  }
  catch (error) {
    console.error('Error sending WhatsApp message:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export const sendWhatsAppFollowUpMessage = async (req: Request, res: Response) => {
  try {
    const { patientName, prefix, phoneNumber, doctorName } = req.body;

    const name = `${prefix} ${patientName}`.trim();

    const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;
    const url = process.env.WHATSAPP_API_URL;

    const templateId = '975511'

    // ===== GoBuzz (followup_appt_remainder) =====
    const payload = {
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(phoneNumber), type: "template",
      template: { name: "followup_appt_remainder", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(name) },
        { type: "text", text: String(doctorName) },
      ] }] },
    };

    const headers = {
      "Content-Type": "application/json",
      apikey: process.env.WHATSAPP_AUTH_TOKEN,
    };

    const response = await sendGoBuzzMessage(payload);

    // GoBuzz confirms a send with a message id. (The old `code === "200"`
    // check was Pinnacle's reply format, so every successful GoBuzz send was
    // reported as a 500.)
    if (response.data?.messages?.[0]?.id) {
      res.status(200).json({
        message: "WhatsApp message sent successfully",
        data: response.data,
      });
    } else {
      console.error("[followup] GoBuzz unexpected response:", JSON.stringify(response.data));
      res.status(502).json({
        message: "Failed to send",
        data: response.data,
      });
    }
  } catch (error: any) {
    // sendGoBuzzMessage already logged the GoBuzz rejection; pass its reason on.
    const gobuzz = error?.response?.data;
    if (gobuzz) {
      res.status(502).json({ message: "WhatsApp send rejected", data: gobuzz });
      return;
    }
    console.error("Error sending WhatsApp message:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};



cron.schedule("0 7 * * *", async () => {
  await updateEstimation();
  await processRepeatedAppointments();
});
cron.schedule("* 8-19 * * *", updateDoctorAssignments);
cron.schedule("0 21 * * *", sendDoctorMessage);
cron.schedule("0 * * * *", async () => {
  await checkAndSendReminders();
  await remainderForAdmin();
  await reminderForServices();
  // Runs on the server (no Cloud Scheduler): cancel not-checked-in appts whose
  // slot was >3h ago, and send doctor login reminders — same work the hourly
  // /cancel-appointments (doctorAvailability) endpoint used to do.
  await cancelExpiredAppointments();
  await checkDoctorAvailability();
});
cron.schedule("0 23 * * *", async () => {
  await markComplete();
  await markCompleteRadio();
});
cron.schedule("50 15 * * *", markComplete);

// Was */1 (every minute). Reduced to */2 to cut load. Adjust the "2" (e.g. */3,
// */5) and/or add a clinic-hours range (e.g. "*/2 7-21 * * *") to reduce further.
cron.schedule("*/2 * * * *", async () => {
  await sendTherapyReminders();
  // Runs on the server (no Cloud Scheduler): patient waiting-time watch — alerts
  // admin when consultation runs past slot duration + grace. Same work the
  // per-minute /one-min (scheduleForWaiting) endpoint used to do.
  await checkPatientWaitingTime();
});


export const sendWhatsAppTemplate = async (
  to: string,
  templateid: string,
  placeholders: string[],
  id?: number
) => {
  try {

    console.log("🚀 Sending GoBuzz Template:", { to, template: templateid, placeholders });
    // ===== GoBuzz (therapy templates) — migrated from Pinnacle =====
    // `templateid` is now a GoBuzz template NAME (from the TEMPLATE map);
    // `placeholders` fill the template body {{1}}..{{n}} in order.
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: formatGoBuzzNumber(to),
      type: "template",
      template: {
        name: templateid,
        language: { code: "en" },
        components: [
          {
            type: "body",
            parameters: (placeholders || []).map((t) => ({ type: "text", text: String(t ?? "") })),
          },
        ],
      },
    };

    const response = await sendGoBuzzMessage(payload);

    console.log("📩 GoBuzz template sent:", response?.data);
    // Update only if whatsappSent is not already true
    if (id) {
      const existing = await prisma.therapyAppointment.findUnique({
        where: { id },
        select: { whatsappSent: true },
      });

      if (!existing?.whatsappSent) {
        await prisma.therapyAppointment.update({
          where: { id },
          data: { whatsappSent: true },
        });
      }
    }

    return response?.data;
  } catch (err) {
    console.error("❌ GoBuzz Template Error:", err);
    return null;
  }
};
// GoBuzz template NAMES for therapy (migrated from Pinnacle numeric ids).
// Names are used verbatim as created in GoBuzz — including the "therpay" /
// "appnt" spellings — since the send must match the approved template name.
export const TEMPLATE = {
  // Cancellation
  PATIENT_CANCEL: "therapy_appt_patient_cancel",
  THERAPIST_CANCEL: "therapist_cancellation_appt",
  DOCTOR_CANCEL: "cancel_doctor_therapy",

  // Confirmation
  PATIENT_CONFIRM: "patient_therpay_confirmation",
  THERAPIST_CONFIRM: "therpay_therapist_confirmation",
  DOCTOR_CONFIRM: "doctor_therapy_confirmation",

  // Reschedule
  PATIENT_RESCHEDULE: "therapy_appt_patient_reschedule",
  THERAPIST_RESCHEDULE: "therapy_appt_therapist_reschedule",
  DOCTOR_RESCHEDULE: "therapy_appnt_doctor_reschedule",

  // Reminder
  PATIENT_REMINDER: "patient_therapy_reminder",
  THERAPIST_REMINDER: "therapist_therapy_reminder",
  DOCTOR_REMINDER: "doctor_therapy_reminder",
};
export const buildPlaceholders = (type: string, appt: any, therapistName: string, doctorName: string) => {
  const therapyNames = getTherapyNames(appt);
  const p = {
    patient: appt.name,
    therapy: therapyNames,
    therapist: therapistName,
    doctor: doctorName,
    date: appt.date,
    time: appt.time,
  };

  switch (type) {
    /** --------------------- CANCELLATION ---------------------- **/
    case "PATIENT_CANCEL":
      return [p.patient, p.therapy, p.therapist, p.date, p.time];

    case "THERAPIST_CANCEL":
      return [p.therapist, p.therapy, p.patient, p.date, p.time];

    case "DOCTOR_CANCEL":
      return [p.doctor, p.therapy, p.patient, p.therapist, p.date, p.time];

    /** ---------------------- CONFIRMATION ---------------------- **/
    case "PATIENT_CONFIRM":
      return [p.patient, p.therapy, p.therapist, p.date, p.time];

    case "THERAPIST_CONFIRM":
      return [p.therapist, p.therapy, p.patient, p.date, p.time];

    case "DOCTOR_CONFIRM":
      return [p.doctor, p.therapy, p.patient, p.therapist, p.date, p.time];

    /** ---------------------- RESCHEDULE ------------------------ **/
    case "PATIENT_RESCHEDULE":
      return [p.patient, p.therapy, p.therapist, p.date, p.time];

    case "THERAPIST_RESCHEDULE":
      return [p.therapist, p.therapy, p.patient, p.date, p.time];

    case "DOCTOR_RESCHEDULE":
      return [p.doctor, p.therapy, p.patient, p.therapist, p.date, p.time];

    /** ---------------------- REMINDER -------------------------- **/
    case "PATIENT_REMINDER":
      return [p.patient, p.therapy, p.therapist, p.date, p.time];

    case "THERAPIST_REMINDER":
      return [p.therapist, p.therapy, p.patient, p.date, p.time];

    case "DOCTOR_REMINDER":
      return [p.doctor, p.therapy, p.patient, p.therapist, p.date, p.time];

    default:
      return [];
  }
};
const getTherapyNames = (appt: any): string => {
  // NEW multi-therapy
  if (Array.isArray(appt.therapies) && appt.therapies.length > 0) {
    return appt.therapies
      .map((t: any) => t.therapy?.name)
      .filter(Boolean)
      .join(", ");
  }

  // LEGACY fallback
  return appt.therapy?.name ?? "";
};


export const sendWhatsAppMessageService = async ({
  doctorName,
  time,
  date,
  patientPhoneNumber,
  doctorPhoneNumber,
  status,
  requestVia,
  prefix,
  patientName
}: {
  doctorName: string;
  time: string;
  date: string;
  patientPhoneNumber: string;
  doctorPhoneNumber?: string;
  status: string;
  requestVia?: string;
  prefix?: string;
  patientName: string;
}) => {

  const url = process.env.WHATSAPP_API_URL;
  const headers = {
    "Content-Type": "application/json",
    apikey: process.env.WHATSAPP_AUTH_TOKEN,
  };

  const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

  const fullName = `${prefix || ''} ${patientName}`.trim();

  let payloads: any[] = [];

  // --------------------
  // Patient Message
  // --------------------
  if (status === 'confirmed') {
    // ===== GoBuzz (appt_status) =====
    payloads.push({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "appt_status", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(fullName) },
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(status) },
        { type: "text", text: String(time) },
        { type: "text", text: String(date) },
      ] }] },
    });
  }

  if (status === 'cancelled') {
    // ===== GoBuzz (patient_cancel_message) =====
    payloads.push({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "patient_cancel_message", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(fullName) },
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(time) },
        { type: "text", text: String(date) },
      ] }] },
    });
  }

  if (status === 'rescheduled') {
    // ===== GoBuzz (appt_status) =====
    payloads.push({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
      template: { name: "appt_status", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(fullName) },
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(status) },
        { type: "text", text: String(time) },
        { type: "text", text: String(date) },
      ] }] },
    });
  }

  // --------------------
  // Doctor Message
  // --------------------
  if (doctorPhoneNumber && ['confirmed', 'cancelled', 'rescheduled'].includes(status)) {
    // ===== GoBuzz (doctor_appts_status) =====
    payloads.push({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(doctorPhoneNumber!), type: "template",
      template: { name: "doctor_appts_status", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(doctorName) },
        { type: "text", text: String(status) },
        { type: "text", text: String(fullName) },
        { type: "text", text: String(time) },
        { type: "text", text: String(date) },
      ] }] },
    });
  }

  // --------------------
  // Send all messages
  // --------------------
  try {
    const responses = [];

    for (const payload of payloads) {
      const res = await sendGoBuzzMessage(payload);
      responses.push(res.data);
    }

    return responses;
  } catch (error) {
    console.error('WhatsApp sending failed:', error);
    throw error;
  }
};


export const sendConfirmedWhatsApp = async ({
  patientName,
  doctorName,
  date,
  time,
  patientPhoneNumber,
  doctorPhoneNumber,
  prefix
}: {
  patientName: string;
  doctorName: string;
  date: string;
  time: string;
  patientPhoneNumber: string;
  doctorPhoneNumber?: string;
  prefix?: string;
}) => {

  const url = process.env.WHATSAPP_API_URL!;
  const headers = {
    "Content-Type": "application/json",
    apikey: process.env.WHATSAPP_AUTH_TOKEN,
  };

  const fromPhoneNumber = process.env.WHATSAPP_FROM_PHONE_NUMBER;

  const fullName = `${prefix || ''} ${patientName}`.trim();
  const formattedDate = formatDateYear(new Date(date));

  const payloads: any[] = [];

  // ✅ Patient message
  // ===== GoBuzz (appt_status) =====
  payloads.push({
    messaging_product: "whatsapp", recipient_type: "individual",
    to: formatGoBuzzNumber(patientPhoneNumber), type: "template",
    template: { name: "appt_status", language: { code: "en" }, components: [{ type: "body", parameters: [
      { type: "text", text: String(fullName) },
      { type: "text", text: String(doctorName) },
      { type: "text", text: "confirmed" },
      { type: "text", text: String(time) },
      { type: "text", text: String(formattedDate) },
    ] }] },
  });

  // ✅ Doctor message
  if (doctorPhoneNumber) {
    // ===== GoBuzz (doctor_appts_status) =====
    payloads.push({
      messaging_product: "whatsapp", recipient_type: "individual",
      to: formatGoBuzzNumber(doctorPhoneNumber), type: "template",
      template: { name: "doctor_appts_status", language: { code: "en" }, components: [{ type: "body", parameters: [
        { type: "text", text: String(doctorName) },
        { type: "text", text: "confirmed" },
        { type: "text", text: String(fullName) },
        { type: "text", text: String(time) },
        { type: "text", text: String(formattedDate) },
      ] }] },
    });
  }

  try {
    for (const payload of payloads) {
      // await axios.post(url, payload, { headers }); // Pinnacle — migrated to GoBuzz
      await sendGoBuzzMessage(payload);
    }
  } catch (error: any) {
    console.error("WhatsApp sending failed:", error?.response?.data || error.message);
    throw error;
  }
};