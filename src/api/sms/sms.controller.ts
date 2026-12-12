import { Request, Response } from 'express';
import * as dotenv from 'dotenv';
import axios from 'axios';
import {
    allowPublicHit,
    allowPublicIp,
    cleanIndianMobile,
    cleanLabel,
    cleanPersonName,
    isOtpCode,
} from '../../service/public-messaging';


dotenv.config();

function formatDateYear(date: Date): string {
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-based
    const year = date.getFullYear().toString().slice(-4); // Get last two digits of year
    return `${day}-${month}-${year}`;
}
export const sendSMS = async (req: Request, res: Response): Promise<void> => {
    // Anonymous (old website build): the 'received' SMS is now sent by
    // POST /appointments from the saved row. Answer OK without sending.
    if (!req.user) {
        res.status(200).json({ message: 'Acknowledgement is sent by the server when the booking is saved' });
        return;
    }
    try {
        const { patientName, doctorName, time, date, patientPhoneNumber, doctorPhoneNumber, status, prefix } = req.body;

        let name = `${prefix} ${patientName}`

        // if (!patientName || !doctorName || !time || !date || !patientPhoneNumber || !doctorPhoneNumber || !status) {
        //    res.status(400).json({ error: 'Missing required fields' });
        // }

        const responses = [];
        let patient_message = '';
        if(status === 'cancelled'){
        patient_message = `Namaste ${name}, your appointment with ${doctorName} at ${time} on ${date} stands cancelled. Please contact 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
        const apiKey = process.env.SMS_API_KEY;
        const apiUrl = process.env.SMS_API_URL;
        const sender = process.env.SMS_SENDER;
        const dltTemplateIdForPatient = process.env.SMS_DLT_TE_ID_FOR_APPT_CANCEL;
        const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patient_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForPatient}`;
        const response = await axios.get(url);
        console.log(response)
        responses.push({ recipient: 'doctor', data: response.data });
        }
        // patient_message =`Hello ${patientName}, your appointment with ${doctorName} is ${status} on ${formatDateYear(new Date(date))} at ${time}. For any questions, please contact 97420 20123. Thank You! Regards, Rashtrotthana Team`;
        patient_message = `Namaste ${name}, your appointment with ${doctorName} is ${status} at ${time}  on ${formatDateYear(new Date(date))}. Please contact 080 6923 9999 for any further assistance. Thank You! Regards, Team Rashtrotthana`
        const apiKey = process.env.SMS_API_KEY;
        const apiUrl = process.env.SMS_API_URL;
        const sender = process.env.SMS_SENDER;
        const dltTemplateIdForPatient = process.env.SMS_DLT_TE_ID_FOR_PATIENT;
        const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patient_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForPatient}`;
        const response = await axios.get(url);
        console.log(response)
        responses.push({ recipient: 'doctor', data: response.data });

        // let doctor_message = `Hi ${doctorName}, you have an ${status} appointment with ${patientName} on ${formatDateYear(new Date(date))} at ${time}. For any questions, please contact 8904943673. Thank You! Regards, Rashtrotthana Team`;
        let doctor_message = `Namaste ${doctorName}, you have a ${status} appointment with ${name}  at ${time}  on ${formatDateYear(new Date(date))}. Please contact 8904943673 / 080 6923 9999 for any further assistance. Regards,Team Rashtrotthana`
        const dltTemplateIdfordoctor = process.env.SMS_DLT_TE_ID_FOR_DOCTOR;
        const urlfordoctor = `${apiUrl}/${sender}/${doctorPhoneNumber}/${encodeURIComponent(doctor_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdfordoctor}`;
        const responseofdoctor = await axios.get(urlfordoctor);
        responses.push({ recipient: 'doctor', data: responseofdoctor.data });

        res.status(200).json({ message: 'SMS sent successfully', data: responses });


        if (status === 'received') {
            // let receive_message = `Hi ${patientName}, We have received your appointment request with ${doctorName}. Our team will process it and get back to you shortly. If you have any immediate questions, please reach out to us at 97420 20123. Thank you!`;
            let receive_message = `Namaste ${patientName},Thank you for choosing ${doctorName}. We have received your appointment request. Please note that appointments depend on the doctor's availability. If there are any changes to your appointment, we request your understanding. Our team will inform you and help you with the next available slot.
For any assistance, please contact us at 080 6923 9999.Regards,
Team Rashtrotthana
`
            const dltTemplateIdforreceived = process.env.SMS_DLT_TE_ID_FOR_RECEIVED;
            const urlforreceived = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(receive_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdforreceived}`;
            const responseofreceived = await axios.get(urlforreceived);
            // console.log(urlforreceived);
            responses.push({ recipient: 'patient (received)', data: responseofreceived.data });
        }
        // if(status === 'otp'){
        //     let otp_message= `Dear ${patientName}, ${patientPhoneNumber} is your One Time Password from Rashtrotthana Hospital for ${doctorName} service. Expires in 2 mins. Please do not share this OTP with anyone.`;
        //     const dltTemplateIdforotp = process.env.SMS_DLT_TE_ID_FOR_OTP;
        //     const urlforotp = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(otp_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdforotp}`;
        //     const responseofotp = await axios.get(urlforotp);
        //     responses.push({ recipient: 'patient (otp)', data: responseofotp.data });
        //     console.log(urlforotp);
        // }

        // res.status(200).json({ message: 'SMS sent successfully', responses });
    } catch (error) {
        console.error('Error sending SMS:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
}
export const sendConfirmedSMS = async ({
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
    const apiKey = process.env.SMS_API_KEY;
    const apiUrl = process.env.SMS_API_URL;
    const sender = process.env.SMS_SENDER;

    const fullName = `${prefix || ''} ${patientName}`.trim();
    const formattedDate = formatDateYear(new Date(date));

    // Patient SMS
    const patientMessage = `Namaste ${fullName}, your appointment with ${doctorName} is confirmed at ${time}  on ${formattedDate}. Please contact 080 6923 9999 for any further assistance. Thank You! Regards, Team Rashtrotthana`;
    const dltTemplateIdForPatient = process.env.SMS_DLT_TE_ID_FOR_PATIENT;
    const patientUrl = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patientMessage)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForPatient}`;
    await axios.get(patientUrl);

    // Doctor SMS
    if (doctorPhoneNumber) {
        const doctorMessage = `Namaste ${doctorName}, you have a confirmed appointment with ${fullName}  at ${time}  on ${formattedDate}. Please contact 8904943673 / 080 6923 9999 for any further assistance. Regards,Team Rashtrotthana`;
        const dltTemplateIdForDoctor = process.env.SMS_DLT_TE_ID_FOR_DOCTOR;
        const doctorUrl = `${apiUrl}/${sender}/${doctorPhoneNumber}/${encodeURIComponent(doctorMessage)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForDoctor}`;
        await axios.get(doctorUrl);
    }
};

export const sendSMSChatbot = async (req: Request, res: Response): Promise<void> => {
    try {

        const responses = []
        let { patientName, otp, service, patientPhoneNumber } = req.body;
        if (!req.user) {
            // Website chatbot / call-back form. The "request received" SMS is sent by
            // the server when the request is saved, so only the OTP SMS is sent here —
            // and only a real code to a real mobile, with plain-text name/service.
            if (!otp) {
                res.status(200).json({ message: 'Acknowledgement is sent by the server when the request is saved' });
                return;
            }
            const phone = cleanIndianMobile(patientPhoneNumber);
            if (!phone || !isOtpCode(otp)) {
                res.status(400).json({ error: 'Invalid phone number or OTP' });
                return;
            }
            if (!allowPublicIp(req, 'otp-sms', 20) || !allowPublicHit(`otp:phone:${phone}`, 5, 60 * 60 * 1000)) {
                res.status(429).json({ error: 'Too many OTP requests. Please try again later.' });
                return;
            }
            patientPhoneNumber = phone;
            patientName = cleanPersonName(patientName) || 'Patient';
            service = cleanLabel(service, 40) || 'Hospital';
        }
        if (otp) {
            let patient_message = `Dear ${patientName}, ${otp} is your One Time Password from Rashtrotthana Hospital for ${service} service. Expires in 2 mins. Please do not share this OTP with anyone.`;

            // console.log(patient_message)
            const apiKey = process.env.SMS_API_KEY;
            const apiUrl = process.env.SMS_API_URL;
            const sender = process.env.SMS_SENDER;
            const dltTemplateIdForOTP = process.env.SMS_DLT_TE_ID_FOR_OTP;
            const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patient_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForOTP}`;
            const response = await axios.get(url);
            responses.push({ recipient: 'otp', data: response.data });

        }
        else {
            let message = `Dear ${patientName}, We have received your request for ${service} from Rashtrotthana Hospital. Our team will get back to you shortly. Thank you for choosing us!`
            const apiKey = process.env.SMS_API_KEY;
            const apiUrl = process.env.SMS_API_URL;
            const sender = process.env.SMS_SENDER;
            const dltTemplateIdforreceivedotp = process.env.SMS_DLT_TE_ID_FOR_CHATBOT;
            const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdforreceivedotp}`;
            const response = await axios.get(url);
            responses.push({ recipient: 'received', data: response.data });
        }
        res.status(200).json({ message: 'SMS sent successfully', responses });

    }
    catch (error) {
        console.error('Error sending SMS:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
}

export const sendSMSforHealthCheckup = async (req: Request, res: Response): Promise<void> => {
    try {
        const { patientName, doctorName, time, date, patientPhoneNumber, doctorPhoneNumber, status, packageName, prefix } = req.body;

        // if (!patientName || !doctorName || !time || !date || !patientPhoneNumber || !doctorPhoneNumber || !status) {
        //    res.status(400).json({ error: 'Missing required fields' });
        // }

        let name = `${prefix} ${patientName}`

        const responses = [];

        let patient_message = '';

        const apiKey = process.env.SMS_API_KEY;
        const apiUrl = process.env.SMS_API_URL;
        const sender = process.env.SMS_SENDER;
        const dltTemplateIdForPatient = process.env.SMS_DLT_TE_ID_FOR_HEALTH_CHECKUP_STATUS;
        if (status === 'Confirmed' || status === 'confirmed' || status === 'Confirm' || status === 'Rescheduled' || status === 'rescheduled') {
            // patient_message = `Namaste ${patientName}, Your ${packageName} package is ${status} for ${formatDateYear(new Date(date))} at ${time}. Kindly note that there is a standard Turnaround Time (TAT) for all investigation reports. We appreciate your patience and recommend consulting your doctor once the reports are ready. For any assistance, please contact 97420 20123. Thank You! Regards, Team Rashtrotthana`;
            patient_message = `Namaste, ${name} Your ${packageName} package is ${status} at ${time} on ${formatDateYear(new Date(date))} Kindly note that there is a standard Turnaround Time (TAT) for all investigation reports. We appreciate your patience and recommend consulting your doctor once the reports are ready. Please contact 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
            const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patient_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForPatient}`;
            const response = await axios.get(url);


            responses.push({ recipient: 'doctor', data: response.data });
            res.status(200).json({ message: 'SMS sent successfully', data: response.data });
        }
        if (status === 'Cancelled' || status === 'Cancel') {
            // let cancel_message = `Namaste ${patientName}, Your ${packageName} package scheduled for ${formatDateYear(new Date(date))} has been Cancelled. For any further assistance or rescheduling, please contact us at 97420 20123. Regards, Team Rashtrotthana`;
            let cancel_message = `Namaste ${name}, Your ${packageName} package scheduled for ${formatDateYear(new Date(date))} has been Cancelled.  Please contact us at 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
            const dltTemplateIdfordoctor = process.env.SMS_DLT_TE_ID_FOR_HEALTH_CHECKUP_CANCEL;
            const urlfordoctor = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(cancel_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdfordoctor}`;
            const responseofdoctor = await axios.get(urlfordoctor);
            responses.push({ recipient: 'doctor', data: responseofdoctor.data });
            res.status(200).json({ message: 'SMS sent successfully', data: responseofdoctor.data });

        }
        if (status === 'pending') {
            // let receive_message = `Namaste ${patientName}, We have received your health check request for the ${packageName} package. Our team will get back to you shortly. For any assistance, feel free to reach out to us at 97420 20123. Thank you! Regards, Rashtrotthana Team`;
            let receive_message = `Namaste ${patientName}, We have received your health check request for the ${packageName} package. Our team will process it and get back to you shortly.. Please contact 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
            const dltTemplateIdforreceived = process.env.SMS_DLT_TE_ID_FOR_HEALTH_CHECKUP_RECEIVED;
            const urlforreceived = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(receive_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdforreceived}`;
            const responseofreceived = await axios.get(urlforreceived);
            // console.log(urlforreceived);
            responses.push({ recipient: 'patient (received)', data: responseofreceived.data });
            res.status(200).json({ message: 'SMS sent successfully', data: responseofreceived.data });
        }
    } catch (error) {
        console.error('Error sending SMS:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
}
export const sendSMSforRadiology = async (req: Request, res: Response): Promise<void> => {
    try {
        const { patientName, doctorName, time, date, patientPhoneNumber, doctorPhoneNumber, status, radioServiceName, prefix } = req.body;

        // if (!patientName || !doctorName || !time || !date || !patientPhoneNumber || !doctorPhoneNumber || !status) {
        //    res.status(400).json({ error: 'Missing required fields' });
        // }

        const responses = [];

        let patient_message = '';
        let name = `${prefix} ${patientName}`

        const apiKey = process.env.SMS_API_KEY;
        const apiUrl = process.env.SMS_API_URL;
        const sender = process.env.SMS_SENDER;
        const dltTemplateIdForPatient = process.env.SMS_DLT_TE_ID_FOR_SERVICE_STATUS;
        if (status === 'Confirmed' || status === 'confirmed' || status === 'Confirm' || status === 'Rescheduled' || status === 'rescheduled') {
            // patient_message = `Namaste ${patientName}, Your ${radioServiceName} package is ${status} for ${formatDateYear(new Date(date))} at ${time}. Kindly note that there is a standard Turnaround Time (TAT) for all investigation reports. We appreciate your patience and recommend consulting your doctor once the reports are ready. For any assistance, please contact 97420 20123. Thank You! Regards, Team Rashtrotthana`;
            patient_message = `Namaste ${name}, Your ${radioServiceName} service is ${status} at ${time} on ${formatDateYear(new Date(date))} Kindly note that there is a standard Turnaround Time (TAT) for all investigation reports. We appreciate your patience and recommend consulting your doctor once the reports are ready. Please contact 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
            const url = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(patient_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdForPatient}`;
            const response = await axios.get(url);


            responses.push({ recipient: 'doctor', data: response.data });
            res.status(200).json({ message: 'SMS sent successfully', data: response.data });
        }
        if (status === 'Cancelled' || status === 'Cancel') {
            // let cancel_message = `Namaste ${patientName}, Your ${radioServiceName} package scheduled for ${formatDateYear(new Date(date))} has been Cancelled. For any further assistance or rescheduling, please contact us at 97420 20123. Regards, Team Rashtrotthana`;
            let cancel_message = `Namaste ${name}, Your ${radioServiceName} service scheduled for ${formatDateYear(new Date(date))} has been Cancelled.  Please contact us at 080 6923 9999 for any further assistance. Regards, Team Rashtrotthana`
            const dltTemplateIdfordoctor = process.env.SMS_DLT_TE_ID_FOR_SERVICE_CANCEL;
            const urlfordoctor = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(cancel_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdfordoctor}`;
            const responseofdoctor = await axios.get(urlfordoctor);
            responses.push({ recipient: 'doctor', data: responseofdoctor.data });
            res.status(200).json({ message: 'SMS sent successfully', data: responseofdoctor.data });

        }
        if (status === 'pending') {
            let receive_message = `Namaste ${patientName}, We have received your health check request for the ${radioServiceName} package. Our team will get back to you shortly. For any assistance, feel free to reach out to us at 080 6923 9999. Thank you! Regards, Rashtrotthana Team`;
            const dltTemplateIdforreceived = process.env.SMS_DLT_TE_ID_FOR_HEALTH_CHECKUP_RECEIVED;
            const urlforreceived = `${apiUrl}/${sender}/${patientPhoneNumber}/${encodeURIComponent(receive_message)}/TXT?apikey=${apiKey}&dltentityid=${process.env.DLT_ENTITY_ID}&dlttempid=${dltTemplateIdforreceived}`;
            const responseofreceived = await axios.get(urlforreceived);
            // console.log(urlforreceived);
            responses.push({ recipient: 'patient (received)', data: responseofreceived.data });
            res.status(200).json({ message: 'SMS sent successfully', data: responseofreceived.data });
        }
    } catch (error) {
        console.error('Error sending SMS:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
}


export const sendOtpSmsNettyfish = async (req: Request, res: Response): Promise<void> => {
    try {
      const { otp } = req.body;
      // Public OTP send: only a real code to a real mobile, with plain-text name/service.
      const patientPhoneNumber = cleanIndianMobile(req.body.patientPhoneNumber);
      const patientName = cleanPersonName(req.body.patientName);
      const service = cleanLabel(req.body.service, 40);

      if (!patientPhoneNumber || !isOtpCode(otp) || !service || !patientName) {
        res.status(400).json({ error: 'Missing required fields' });
        return;
      }
  
      // Compose the OTP message
      const message = `Dear ${patientName}, your One Time Password (OTP) for ${service} from Vasavi Hospitals is ${otp}. It will expire in 2 minutes. Please do not share it with anyone.`;
  
      // Nettyfish API credentials — env only (the hard-coded fallbacks were removed).
      const nettyfishKey = process.env.NETTYFISH_API_KEY;
      const nettyfishClient = process.env.NETTYFISH_CLIENT_ID;
      if (!nettyfishKey || !nettyfishClient) {
        res.status(503).json({ error: 'SMS provider not configured' });
        return;
      }
      const apiUrl = process.env.NETTYFISH_SMS_URL || 'https://sms.nettyfish.com/api/v2/SendSMS';
      const payload = {
        SenderId: process.env.NETTYFISH_SENDER_ID || 'VSVIHL',
        Is_Unicode: false,
        Is_Flash: false,
        PrincipleEntityId: process.env.NETTYFISH_ENTITY_ID || '1201162159417491077',
        TemplateId: process.env.NETTYFISH_TEMPLATE_ID || '1707176181130933376',
        Message: message,
        MobileNumbers: patientPhoneNumber,
        ApiKey: nettyfishKey,
        ClientId: nettyfishClient,
      };
  
      const headers = {
        'Content-Type': 'application/json',
      };
  
      // Send SMS via Nettyfish API
      const response = await axios.post(apiUrl, payload, { headers });
  
      res.status(200).json({
        message: 'OTP SMS sent successfully via Nettyfish',
        data: response.data,
      });
    } catch (error: any) {
      console.error('Error sending OTP SMS:', error.response?.data || error.message);
      res.status(500).json({
        error: 'Failed to send OTP SMS',
        details: error.response?.data || error.message,
      });
    }
  };