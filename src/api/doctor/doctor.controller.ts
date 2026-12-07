import { Request, Response } from 'express';
import DoctorResolver from './doctor.resolver';
import prisma from '../../service/prisma-client';
import DoctorRepository from './doctor.repository';
import moment from 'moment-timezone';
import formidable from "formidable";
import fs from "fs";
import path from "path";
import { saveFileToStorage } from '../../service/local-file-store';
import { allowedType, randomToken, EXT_FOR_TYPE } from '../../service/upload-safety';
import {
  recordDoctorChange, countLiveAppointments, dayRangeLabel, doctorName as lookupDoctorName,
  istDay, currentTimetable, timetableOf, timetableChange, FieldChange,
} from './doctor-change-log';

// --- DEPRECATED: external FTP upload (replaced by local-file-store) ---------
// Files now live on the API server under PDF_STORAGE_DIR, served via /files.
// Hardcoded FTP credentials removed for security.
// import { Client } from "basic-ftp";
// const FTP_CONFIG = {
//   host: "srv680.main-hosting.eu",  // Your FTP hostname
//   user: "u948610439",       // Your FTP username
//   password: "<moved to rotation — was hardcoded>",
//   secure: false                    // Set to true if using FTPS
// };
// ---------------------------------------------------------------------------
// 🧼 Helper to sanitize file names
function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}


const resolver = new DoctorResolver();
const doctorRepository = new DoctorRepository();

export const createDoctor = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      name,
      email,
      phone_number,
      departmentName, // This is the department name coming from frontend
      qualification,
      availabilityDays, // Days available // Timing from frontend (e.g., "09:00-10:00")
      slotDuration, // Duration of each slot
      unavailableDates, // Dates when doctor is unavailable
      unavailableSlots,
      availability,
      doctorType,
      createdBy, // User ID of the person creating the doctor
    } = req.body;
    console.log(req.body)

    let availableFrom = req.body.availableFrom;
    // Validation to ensure all required fields are present
    if (!name || !phone_number || !departmentName || !slotDuration || !availabilityDays) {
      res.status(400).json({ error: 'All fields are required.' });
      return;
    }

    // Find the department by its name to get its ID
    const foundDepartment = await prisma.department.findUnique({
      where: {
        name: departmentName,
      },
    });

    if (!foundDepartment) {
      res.status(400).json({ error: 'Invalid department name.' });
      return;
    }

    // Reject duplicates: phone is stored with or without the 91 prefix, so match on the last 10 digits.
    const last10 = String(phone_number).replace(/\D/g, '').slice(-10);
    const trimmedEmail = typeof email === 'string' ? email.trim() : '';
    const duplicate = await prisma.doctor.findFirst({
      where: {
        OR: [
          { phone_number: last10 },
          { phone_number: `91${last10}` },
          ...(trimmedEmail ? [{ email: trimmedEmail }] : []),
        ],
      },
      select: { name: true, phone_number: true, email: true, isActive: true },
    });
    if (duplicate) {
      const field = duplicate.phone_number.slice(-10) === last10 ? 'mobile number' : 'email';
      const inactiveHint = duplicate.isActive === false ? ' (inactive — reactivate them from Inactive Doctors)' : '';
      res.status(409).json({ error: `A doctor with this ${field} already exists: ${duplicate.name}${inactiveHint}.` });
      return;
    }

    // Map through the availabilityDays object and create an array of available days
    // const availableDaysArray = Object.keys(availabilityDays).filter(day => availabilityDays[day]);
    // const availability = Object.entries(availabilityDays)
    //   .filter(([day, isAvailable]) => isAvailable)
    //   .map(([day]) => ({
    //     day,
    //     availableFrom: availableTime,
    //     availableTo: slotTiming,
    //   }));
    const availableDaysArray = [];
    for (const [day, isAvailable] of Object.entries(availabilityDays)) {
      if (isAvailable) {
        availableDaysArray.push({
          day,
          availableFrom,
          slotDuration,
        });
      }
    }
    // Create the doctor with the correct departmentId and availability details
    const newDoctor = await prisma.doctor.create({
      data: {
        name,
        email,
        phone_number,
        qualification,
        availableFrom,
        slotDuration,
        departmentId: foundDepartment.id,
        departmentName: foundDepartment.name,
        doctorType,
        // KMC registration no. — printed on prescriptions and visit summaries.
        kmcNumber: typeof req.body.kmcNumber === 'string' ? req.body.kmcNumber.trim() || null : undefined,
        createdBy: createdBy, // User ID of the person creating the doctor
        availability: {
          create: availability
        },
        unavailableDates: unavailableDates ? {
          create: unavailableDates.map((date: string) => ({
            date: new Date(date),
          })),
        } : undefined,
      },
      include: {
        department: true, // Include department to get its details
      },

    });
    console.log("unavailableSlots", unavailableSlots)
    // Create unavailable slots if they exist
    //  if (unavailableSlots && unavailableSlots.length > 0) {
    //   console.log("unavailableSlots in if", unavailableSlots)
    //   try {
    //     await prisma.unavailableSlot.createMany({
    //       data: unavailableSlots.map((time: string) => ({
    //         doctorId: newDoctor.id,
    //         time: time,
    //       })),
    //     });

    //     console.log("Unavailable Slots Inserted Successfully");
    //   } catch (error) {
    //     console.error("Error inserting unavailable slots:", error);
    //   }
    // }


    console.log("after added", newDoctor)
    const timetable = timetableChange(new Map(), timetableOf(Array.isArray(availability) ? availability : []));
    await recordDoctorChange(req, {
      action: 'CREATE',
      doctorId: newDoctor.id,
      doctorName: newDoctor.name,
      summary: `Added — ${newDoctor.departmentName}${doctorType ? ` · ${doctorType}` : ''}`,
      details: { department: newDoctor.departmentName, doctorType: newDoctor.doctorType, timings: timetable?.to ?? null },
    }, createdBy);
    res.status(201).json(newDoctor);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
};

// export const getDoctors = async (req: Request, res: Response) => {
//   try {
//     const doctors = await prisma.doctor.findMany({
//       include: {
//         availability: true,
//         department: true, // Include department to get its details
//       },
//     });
//     res.json(doctors);
//   } catch (error: any) {
//     res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
//   }
// };
// export const getDoctors = async (req: Request, res: Response) => {
//   try {
//     const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : new Date();

//     const doctors = await prisma.doctor.findMany({
//       include: {
//         availability: {
//           where: {
//             updatedAt: {
//               lte: requestedDate, // Get availability up to the requested date
//             },
//           },
//           orderBy: {
//             updatedAt: 'desc', // Get the most recent availability record for that date
//           },
//         },
//         department: true, // Include department to get its details
//       },
//     });
//     res.json(doctors);
//   } catch (error: any) {
//     res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
//   }
// };
export const getDoctors = async (req: Request, res: Response) => {
  try {
    // Capture the date from the query parameter, defaulting to the current date if not provided
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate
    const isToday = requestedDate.toDateString() === indianDate.toDateString();
    const isFuture = requestedDate > indianDate;
    const today = new Date();
    const startOfToday = new Date(today.setHours(0, 0, 0, 0));
    const endOfToday = new Date(today.setHours(23, 59, 59, 999));

    const doctors = await prisma.doctor.findMany({
      where:{
        isActive: true, // Ensure only active doctors are fetched
      },
      include: {
        availability: {
          where: isToday
            ? {
                OR: [
                  {
                    updatedAt: {
                      gte: startOfToday,
                      lte: endOfToday,
                    },
                  },
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : isFuture
            ? {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              },
          orderBy: {
            updatedAt: 'desc',
          },
        },
        department: true, // Include department to get its details
        unavailableDates: true,
        bookedSlots: true,
      },
    });

    const filteredDoctors = doctors.map((doctor) => {
      const relevantAvailability = doctor.availability.filter((avail) => {
        if (isToday) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else if (isFuture) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else {
          return avail.updatedAt === null || avail.updatedAt <= requestedDate;
        }
      }).slice(0, 1); // Take only the most relevant availability
      // console.log("Relevant Availability:", relevantAvailability);
      return {
        ...doctor,
        availability: relevantAvailability,
      };
    });
    // console.log("Filtered Doctors:", filteredDoctors, "Requested Date:", requestedDate);

    res.json(doctors);
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};
export const getDoctorsWithDeActive = async (req: Request, res: Response) => {
  try {
    // Capture the date from the query parameter, defaulting to the current date if not provided
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate
    const isToday = requestedDate.toDateString() === indianDate.toDateString();
    const isFuture = requestedDate > indianDate;
    const today = new Date();
    const startOfToday = new Date(today.setHours(0, 0, 0, 0));
    const endOfToday = new Date(today.setHours(23, 59, 59, 999));

    const doctors = await prisma.doctor.findMany({
      include: {
        availability: {
          where: isToday
            ? {
                OR: [
                  {
                    updatedAt: {
                      gte: startOfToday,
                      lte: endOfToday,
                    },
                  },
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : isFuture
            ? {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              },
          orderBy: {
            updatedAt: 'desc',
          },
        },
        department: true, // Include department to get its details
        unavailableDates: true,
        bookedSlots: true,
      },
    });

    const filteredDoctors = doctors.map((doctor) => {
      const relevantAvailability = doctor.availability.filter((avail) => {
        if (isToday) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else if (isFuture) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else {
          return avail.updatedAt === null || avail.updatedAt <= requestedDate;
        }
      }).slice(0, 1); // Take only the most relevant availability
      // console.log("Relevant Availability:", relevantAvailability);
      return {
        ...doctor,
        availability: relevantAvailability,
      };
    });
    // console.log("Filtered Doctors:", filteredDoctors, "Requested Date:", requestedDate);

    res.json(doctors);
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};
export const getDoctorDetails = async (req: Request, res: Response) => {
  try {
    // Capture the date from the query parameter, defaulting to the current date if not provided
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate
    console.log("Requested Date:", requestedDate);
    const formattedDate = requestedDate.toISOString().split('T')[0]; // Convert to "YYYY-MM-DD"
    console.log("Formatted Date:", formattedDate);

    const isToday = requestedDate.toDateString() === indianDate.toDateString();
    const isFuture = requestedDate > indianDate
    const today = new Date();
    const startOfToday = new Date(today.setHours(0, 0, 0, 0));
    const endOfToday = new Date(today.setHours(23, 59, 59, 999));
    const isPast = requestedDate < startOfToday;

    const doctors = await prisma.doctor.findMany({
      where: isPast ? {} : { isActive: true },
      include: {
        availability: {
          where: isToday
            ? {
                OR: [
                  {
                    updatedAt: {
                      gte: startOfToday,
                      lte: endOfToday,
                    },
                  },
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : isFuture
            ? {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              },
          orderBy: {
            updatedAt: 'desc',
          },
        },
        
        
        department: true, // Include department to get its details
        unavailableDates: true,
        bookedSlots: {
          where: {
            date: formattedDate, // Fetch only slots for the requested date
          },
        },
        extraSlots: {
          where: {
            date: formattedDate, // Fetch only extra slots for the requested date
          },
        },
        unavailableSlots: {
          where: {
            date: formattedDate, // Fetch only unavailable slots for the requested date
          },
          select: {
            time: true,
          },
        },
        ExtraSlotCount: {
          where: {
            date: formattedDate,
          }
        }
      },
    });
    // console.log(doctors,"doctors")
    const filteredDoctors = doctors.map((doctor) => {
      const relevantAvailability = doctor.availability.filter((avail) => {
        if (isToday) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else if (isFuture) {
          return avail.updatedAt && avail.updatedAt <= requestedDate;
        } else {
          return avail.updatedAt === null || avail.updatedAt <= requestedDate;
        }
      }).slice(0, 1); // Take only the most relevant availability
      // console.log("Relevant Availability:", relevantAvailability);
      return {
        ...doctor,
        availability: relevantAvailability,
      };
    });
    // console.log("Filtered Doctors:", filteredDoctors, "Requested Date:", requestedDate);

    res.json(doctors);
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
}

// Paged version of getDoctorDetails for the Doctor Availability board.
// Same date rules and includes, but the heavy includes are loaded only for the requested page.
export const getDoctorDetailsPaged = async (req: Request, res: Response) => {
  try {
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate
    const formattedDate = requestedDate.toISOString().split('T')[0]; // Convert to "YYYY-MM-DD"

    const isToday = requestedDate.toDateString() === indianDate.toDateString();
    const isFuture = requestedDate > indianDate
    const today = new Date();
    const startOfToday = new Date(today.setHours(0, 0, 0, 0));
    const endOfToday = new Date(today.setHours(23, 59, 59, 999));
    const isPast = requestedDate < startOfToday;

    const limit = Math.max(1, parseInt(req.query.limit as string) || 10);
    const departmentQuery = typeof req.query.department === 'string' ? req.query.department.trim().toLowerCase() : '';
    const searchQuery = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

    // Step 1: light list (no includes) to filter, sort and count
    const lightDoctors = await prisma.doctor.findMany({
      where: isPast ? {} : { isActive: true },
      select: { id: true, name: true, departmentName: true },
    });

    const stripPrefix = (name: string) => name.replace(/^(Dr\.|Ms\.|Mr\.|Mrs\.)\s*/i, '').trim();

    const matched = lightDoctors
      .filter(doctor => {
        const matchesDepartment = departmentQuery === '' || doctor.departmentName?.toLowerCase().includes(departmentQuery);
        const matchesDoctor = searchQuery === '' || doctor.name.toLowerCase().includes(searchQuery);
        return matchesDepartment && matchesDoctor;
      })
      .sort((a, b) => stripPrefix(a.name).localeCompare(stripPrefix(b.name)));

    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(Math.max(1, parseInt(req.query.page as string) || 1), totalPages);
    const pageIds = matched.slice((page - 1) * limit, page * limit).map(doctor => doctor.id);

    // Step 2: full details only for the doctors on this page
    const doctors = pageIds.length === 0 ? [] : await prisma.doctor.findMany({
      where: { id: { in: pageIds } },
      include: {
        availability: {
          where: isToday
            ? {
                OR: [
                  {
                    updatedAt: {
                      gte: startOfToday,
                      lte: endOfToday,
                    },
                  },
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : isFuture
            ? {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              }
            : {
                OR: [
                  { updatedAt: null },
                  {
                    updatedAt: {
                      lte: requestedDate,
                    },
                  },
                ],
              },
          orderBy: {
            updatedAt: 'desc',
          },
        },
        department: true,
        unavailableDates: true,
        bookedSlots: {
          where: {
            date: formattedDate,
          },
        },
        extraSlots: {
          where: {
            date: formattedDate,
          },
        },
        unavailableSlots: {
          where: {
            date: formattedDate,
          },
          select: {
            time: true,
          },
        },
        ExtraSlotCount: {
          where: {
            date: formattedDate,
          }
        }
      },
    });

    // Keep the page in sorted order (findMany with `in` does not preserve it)
    const orderIndex = new Map(pageIds.map((id, index) => [id, index]));
    doctors.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));

    res.json({
      doctors,
      total,
      page,
      totalPages,
      // id/name of every doctor for the date, used by the bulk-unavailable dialog
      allDoctors: lightDoctors.map(doctor => ({ id: doctor.id, name: doctor.name })),
    });
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
}


export const getFutureBookedSlots = async (req: Request, res: Response) => {
  try {
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate
    const doctorId = parseInt(req.query.doctorId as string);

    const futureBookedSlots = await prisma.bookedSlot.findMany({
      where: {
        doctorId: doctorId,
        date: {
          gte: requestedDate.toISOString().split('T')[0], // Get booked slots after the requested date
        },
      },
      orderBy: {
        date: 'asc', // Order by date in ascending order
      },
    });

    res.json(futureBookedSlots);
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};


export const getFutureBookedSlotsBoth = async (req: Request, res: Response): Promise<void> => {
  try {
    const usEasternTime = moment().tz('America/New_York');
    const indianTime = usEasternTime.clone().tz("Asia/Kolkata");

    const indianDate = indianTime.toDate();
    const requestedDate = req.query.date && typeof req.query.date === 'string' ? new Date(req.query.date) : indianDate;
    const doctorId = parseInt(req.query.doctorId as string);
    const individualAvailability = req.query.individualAvailability === 'true';
    const day = Number(req.query.dayOfWeek)
    console.log(day)

    if (isNaN(doctorId)) {
      res.status(400).json({ error: 'Invalid doctorId' });
      return;
    }

    let futureBookedSlots;

    if (individualAvailability) {
      console.log("Individual Availability:", individualAvailability);
      // Individual availability: check booked slots only for the specific day of the week
      const requestedDayOfWeek = requestedDate.getDay();

      // Fetch all future booked slots for the doctor and filter based on day of the week
      futureBookedSlots = await prisma.bookedSlot.findMany({
        where: {
          doctorId: doctorId,
          date: {
            gte: requestedDate.toISOString().split('T')[0], // Get booked slots after the requested date
          },
        },
        orderBy: {
          date: 'asc', // Order by date in ascending order
        },
      });
      console.log(futureBookedSlots, "Future Booked Slots:", futureBookedSlots);
      // Filter booked slots to only include those on the requested day of the week
      futureBookedSlots = futureBookedSlots.filter((slot) => {
        const slotDate = new Date(slot.date);
        console.log(slotDate.getDay(), day)
        return slotDate.getDay() === day;
      });
      console.log("Future Booked Slots:", futureBookedSlots);
    } else {
      // General availability: check all future booked slots for the doctor
      futureBookedSlots = await prisma.bookedSlot.findMany({
        where: {
          doctorId: doctorId,
          date: {
            gte: requestedDate.toISOString().split('T')[0], // Get booked slots after the requested date
          },
        },
        orderBy: {
          date: 'asc', // Order by date in ascending order
        },
      });
    }
    console.log("Future Booked Slots:", futureBookedSlots, requestedDate, requestedDate.toISOString().split('T')[0], doctorId);
    res.json(futureBookedSlots);
  } catch (error: any) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};



export const getDoctorById = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id } = req.params;

    // Convert id to integer and handle non-numeric ids
    const doctorId = parseInt(id, 10);
    // Return a response if id is not a valid number
    if (isNaN(doctorId)) {
      return res.status(400).json({ error: 'Id is wrong' });
    }

    // Find the doctor by ID in the database
    const doctor = await prisma.doctor.findUnique({
      where: { id: doctorId },
      include: { availability: true, department: true },
    });

    if (!doctor) {
      return res.status(404).json({ error: 'Doctor not found' });
    }

    return res.status(200).json(doctor);
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : 'Internal server error',
    });
  }
};

export const updateDoctorUserId = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ error: 'userId is required.' });
      return;
    }
    const updated = await prisma.doctor.update({
      where: { id: Number(id) },
      data: { userId },
    });
    res.status(200).json(updated);
  } catch (error) {
    console.error('updateDoctorUserId error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};

export const updateDoctor = async (req: Request, res: Response) => {
  console.log("Update Request Body before try:", req.body);
  try {
    const { id } = req.params;
    const {
      name,
      email,
      phone_number,
      departmentName,
      qualification,
      availabilityDays,
      unavailableDates = [],
      unavailableSlots = [],
      availability,
      doctorType,
      userId,
      createdBy,
      updatedBy,
      roomNo
    } = req.body;
    const slotDuration = parseInt(req.body.slotDuration);
    let availableFrom = req.body.availableFrom;
    console.log(slotDuration)
    console.log("Update Request Body:", req.body);

    // Validation: Ensure all required fields are present
    if (!name || !phone_number || !departmentName || !slotDuration) {
      res.status(400).json({ error: 'All fields are required.' });
      return;
    }

    // Find the department by its name to get its ID
    const foundDepartment = await prisma.department.findUnique({
      where: {
        name: departmentName,
      },
    });

    if (!foundDepartment) {
      res.status(400).json({ error: 'Invalid department name.' });
      return;
    }

    // Snapshot before the write, for the change log.
    const before = await prisma.doctor.findUnique({ where: { id: Number(id) } });
    const timetableBefore = await currentTimetable(Number(id));

    // Update the doctor with the basic fields
    await prisma.doctor.update({
      where: { id: Number(id) },
      data: {
        name,
        email,
        phone_number,
        qualification,
        departmentId: foundDepartment.id,
        departmentName: foundDepartment.name,
        availableFrom,
        slotDuration,
        doctorType,
        userId,
        roomNo,
        // Only touched when the form sends it, so older callers can't blank it.
        kmcNumber: typeof req.body.kmcNumber === 'string' ? req.body.kmcNumber.trim() || null : undefined,
        createdBy: createdBy, // User ID of the person creating the doctor
        updatedBy: updatedBy, // User ID of the person updating the doctor

      },
    });

    // Delete and recreate availability entries
    // await prisma.doctorAvailability.deleteMany({
    //   where: {
    //     doctorId: Number(id),
    //   },
    // });

    // const availabilityEntries = Object.entries(availabilityDays)
    //   .filter(([day, isAvailable]) => isAvailable)
    //   .map(([day]) => ({
    //     day,
    //     availableFrom,
    //     slotDuration,
    //     doctorId: Number(id),
    //   }));
    console.log("availability", availability)
    const availabilityEntries = availability.map((avail: { day: string; availableFrom: string; slotDuration: number,createdBy:string }) => ({
      day: avail.day,
      availableFrom: avail.availableFrom,
      slotDuration: avail.slotDuration,
      doctorId: Number(id), // Use the doctor ID here to link the availability
      createdBy: avail.createdBy, // User ID of the person creating the availability
    }));

    if (availabilityEntries.length > 0) {
      await prisma.doctorAvailability.createMany({
        data: availabilityEntries,
      });
    }

    // // Delete and recreate unavailable dates
    // await prisma.unavailableDates.deleteMany({
    //   where: {
    //     doctorId: Number(id),
    //   },
    // });

    // const unavailableDateEntries = unavailableDates.map((date: string) => ({
    //   date: new Date(date),
    //   doctorId: Number(id),
    // }));

    // if (unavailableDateEntries.length > 0) {
    //   await prisma.unavailableDates.createMany({
    //     data: unavailableDateEntries,
    //   });
    // }

    // Return the updated doctor along with availability and unavailable dates
    const doctorWithRelations = await prisma.doctor.findUnique({
      where: { id: Number(id) },
      include: {
        availability: true,
        unavailableDates: true,
        department: true, // Include department to get its details
      },
    });

    if (before && doctorWithRelations) {
      const str = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));
      const fields: Array<[string, unknown, unknown]> = [
        ['Name', before.name, doctorWithRelations.name],
        ['Department', before.departmentName, doctorWithRelations.departmentName],
        ['Type', before.doctorType, doctorWithRelations.doctorType],
        ['Room', before.roomNo, doctorWithRelations.roomNo],
        ['Phone', before.phone_number, doctorWithRelations.phone_number],
        ['Email', before.email, doctorWithRelations.email],
        ['Qualification', before.qualification, doctorWithRelations.qualification],
        ['Slot duration', before.slotDuration, doctorWithRelations.slotDuration],
      ];
      const changes: FieldChange[] = fields
        .filter(([, a, b]) => str(a) !== str(b))
        .map(([field, a, b]) => ({ field, from: str(a), to: str(b) }));
      if (availabilityEntries.length > 0) {
        const t = timetableChange(timetableBefore, timetableOf(availabilityEntries));
        if (t) changes.push(t);
      }
      if (changes.length > 0) {
        await recordDoctorChange(req, {
          action: changes.length === 1 && changes[0].field === 'Room' ? 'ROOM_CHANGE' : 'UPDATE',
          doctorId: doctorWithRelations.id,
          doctorName: doctorWithRelations.name,
          summary: changes.length === 1 && changes[0].field === 'Room'
            ? `Room changed to ${changes[0].to ?? '—'}`
            : `Updated: ${changes.map((c) => c.field).join(', ')}`,
          changes,
        }, updatedBy);
      }
    }

    res.status(200).json(doctorWithRelations);
  } catch (error) {
    console.error("Update Error:", error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};

export const addUnavailableSlots = async (req: Request, res: Response) => {
  try {
    const { doctorId, date, times, userId } = req.body;

    // Ensure all required fields are provided
    if (!doctorId || !date || !times || !Array.isArray(times)) {
      res.status(400).json({ error: 'Doctor ID, date, and an array of times are required.' });
      return;
    }

    // Validate the date format
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRegex.test(date)) {
      res.status(400).json({ error: 'Invalid date format. Expected format: YYYY-MM-DD.' });
      return;
    }

    // Delete existing unavailable slots for that date and doctor (if any)
    await prisma.unavailableSlot.deleteMany({
      where: {
        doctorId: Number(doctorId),
        date: date,
      },
    });

    // Insert new unavailable slots for the given date and doctor
    const unavailableSlotEntries = times.map((time: string) => ({
      doctorId: Number(doctorId),
      date: date,
      time,
      createdBy: userId
    }));

    if (unavailableSlotEntries.length > 0) {
      await prisma.unavailableSlot.createMany({
        data: unavailableSlotEntries,
      });
    }
    console.log("unavailableSlotEntries", unavailableSlotEntries)
    const blockedTimes = times.map(String);
    await recordDoctorChange(req, {
      action: 'SLOTS_BLOCKED',
      doctorId: Number(doctorId),
      doctorName: await lookupDoctorName(Number(doctorId)),
      summary: blockedTimes.length
        ? `${blockedTimes.length} slot${blockedTimes.length === 1 ? '' : 's'} blocked on ${dayRangeLabel(date, date)}`
        : `Blocked slots cleared on ${dayRangeLabel(date, date)}`,
      details: { date, times: blockedTimes },
      affectedBookings: blockedTimes.length ? await countLiveAppointments(Number(doctorId), date, date, blockedTimes) : 0,
    }, userId);
    res.status(201).json({ message: 'Unavailable slots updated successfully.' });
  } catch (error) {
    console.error('Error adding unavailable slots:', error);
    res.status(500).json({ error: 'An error occurred while updating unavailable slots.' });
  }
};

export const getUnavailableSlots = async (req: Request, res: Response) => {
  try {
    const doctorId = req.params.id;

    if (!doctorId) {
      res.status(400).json({ error: 'Doctor ID is required.' });
      return;
    }

    const unavailableSlots = await prisma.unavailableSlot.findMany({
      where: {
        doctorId: Number(doctorId),
      },
      select: {
        date: true,
        time: true,
      },
    });

    // Format the response to group times by date
    const response = unavailableSlots.reduce((acc: any, slot) => {
      if (!acc[slot.date]) {
        acc[slot.date] = [];
      }
      acc[slot.date].push(slot.time);
      return acc;
    }, {});

    res.status(200).json(response);
  } catch (error) {
    console.error('Error fetching unavailable slots:', error);
    res.status(500).json({ error: 'An error occurred while fetching unavailable slots' });
  }
};

export const getUnavailableSlotsByDate = async (req: Request, res: Response): Promise<void> => {
  try {
    const docId = parseInt(req.params.docId);
    const date = req.params.date;

    if (isNaN(docId)) {
      res.status(400).json({ error: 'Invalid doctor ID' }); // Removed `return`
      return; // Ensure the function exits after sending a response
    }

    const unavailableSlots = await prisma.unavailableSlot.findMany({
      where: {
        doctorId: docId,
        date: date,
      },
    });

    res.status(200).json(unavailableSlots); // Removed `return`
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Cannot fetch unavailable slots' }); // Removed `return`
  }
};

export const deleteDoctor = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const doctorId = Number(id);

    // Validate that id is a number
    if (isNaN(doctorId)) {
      res.status(400).json({ error: 'Invalid doctor ID' });
      return;
    }

    // // Step 1: Delete related booked slots
    // await prisma.bookedSlot.deleteMany({
    //   where: { doctorId },
    // });

    // // Step 2: Delete related unavailable dates
    // await prisma.unavailableDates.deleteMany({
    //   where: { doctorId },
    // });

    // // Step 3: Delete related doctor availability
    // await prisma.doctorAvailability.deleteMany({
    //   where: { doctorId },
    // });

    // // Step 4: Delete related appointments
    // await prisma.appointment.deleteMany({
    //   where: { doctorId },
    // });

    const toDelete = await prisma.doctor.findUnique({ where: { id: doctorId }, select: { name: true, departmentName: true } });

    // Step 5: Finally, delete the doctor
    await prisma.doctor.delete({
      where: { id: doctorId },
    });

    await recordDoctorChange(req, {
      action: 'DELETE',
      doctorId,
      doctorName: toDelete?.name ?? `Doctor #${doctorId}`,
      summary: `Removed${toDelete?.departmentName ? ` — ${toDelete.departmentName}` : ''}`,
    });

    res.json({ message: 'Doctor and related records deleted successfully' });
  } catch (error: any) {
    console.error('Error deleting doctor:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};

export const getDoctorAvailability = async (req: Request, res: Response): Promise<void> => {
  try {
    console.log("Doctor ID from doctor:", req.query.doctorId);
    // Get doctorId from query and parse it to a number
    const doctorIdStr = req.query.doctorId as string;
    if (!doctorIdStr) {
      res.status(400).json({ error: 'Doctor ID is missing in the query parameters.' });
      return
    }

    // Convert doctorId to a number
    const doctorId = parseInt(doctorIdStr, 10);

    // Validate that doctorId is a number
    if (isNaN(doctorId)) {
      res.status(400).json({ error: 'id is not wrong' });
      return
    }

    const date = req.query.date as string;
    const dateObject = new Date(date);

    // Convert the date object to the day of the week
    const day = dateObject.toLocaleString('en-us', { weekday: 'short' }).toLowerCase();
    console.log("Day:", day);

    // Call the resolver to get availability
    const availability = await resolver.getDoctorAvailability(doctorId, day, date);
    res.status(200).json(availability);
    return;
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Internal server error',
    });
    return;
  }
};
// In-process mutex keyed by `${doctorId}|${date}|${time}`. Serializes the findFirst+create
// pair in addBookedSlot so two concurrent reschedule clicks for the same slot can't both
// pass the "is it free?" check before either commits. The loser sees the winner's row and
// gets the existing 400. Single-process only — clustered Node would need a DB unique
// constraint or a distributed lock to be race-free.
const slotLocks = new Map<string, Promise<void>>();
export async function withSlotLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = slotLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => mine);
  slotLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    // GC: drop the entry if no one is queued behind me so the map can't grow unbounded.
    if (slotLocks.get(key) === chained) {
      slotLocks.delete(key);
    }
  }
}

export const addBookedSlot = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, date, time, userId } = req.body;

    if (!doctorId || !date || !time) {
      res.status(400).json({ error: 'Doctor ID, date, and time are required.' });
      return;
    }

    await withSlotLock(`${doctorId}|${date}|${time}`, async () => {
      const existingBooking = await prisma.bookedSlot.findFirst({
        where: {
          doctorId,
          date,
          time,
        },
      });
      console.log("Existing Booking:", existingBooking);
      if (existingBooking) {
        res.status(400).json({ error: 'Selected slot is already booked' });
        return;
      }

      const bookedSlot = await prisma.bookedSlot.create({
        data: {
          doctorId,
          date,
          time,
          complete: false,
          createdBy: userId
        },
      });
      console.log("Booked Slot is working:", bookedSlot);

      res.status(201).json(bookedSlot);
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
};

export const getBookedSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, date } = req.query;

    // Validate the request parameters
    if (!doctorId || !date) {
      res.status(400).json({ error: 'Doctor ID and date are required.' });
      return;
    }

    // Query booked slots for the given doctor and date
    const bookedSlots = await prisma.bookedSlot.findMany({
      where: {
        doctorId: Number(doctorId),
        date: date as string,
      },
      select: {
        time: true,
        complete: true
      },
    });

    // Extract the times from the booked slots
    const bookedTimes = bookedSlots;

    res.status(200).json(bookedTimes);
  } catch (error) {
    console.error('Error fetching booked slots:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};
/**
 * Release a booked slot.
 *
 * `appointmentId` is optional but should be sent whenever the caller is
 * releasing a slot on behalf of one appointment — the reschedule flow does
 * exactly that with the OLD slot. Without it the delete can only match on
 * (doctorId, date, time), which removes EVERY hold at that time, including
 * another patient's confirmed slot; that is what left a confirmed appointment
 * showing as an available slot in the grid.
 *
 * Omitting it keeps the original behaviour for genuine "free this slot
 * outright" admin use.
 */
export const cancelBookedSlot = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, date, time, appointmentId } = req.body;
    console.log("Doctor ID:", req.body);

    // Validate the request parameters
    if (!doctorId || !date || !time) {
      res.status(400).json({ error: 'Doctor ID, date, and time are required.' });
      return;
    }

    const ownedBy = Number(appointmentId);
    const scoped = Number.isInteger(ownedBy) && ownedBy > 0;
    // `appointmentId: null` covers rows written before the column existed and
    // reservations not yet claimed by their appointment.
    const where = scoped
      ? { doctorId, date, time, OR: [{ appointmentId: ownedBy }, { appointmentId: null }] }
      : { doctorId, date, time };

    // Check if the slot is already canceled
    const existingBooking = await prisma.bookedSlot.findMany({ where });

    if (!existingBooking) {
      res.status(404).json({ error: 'No booking found for the selected slot' });
      return;
    }
    console.log("Existing Booking:", existingBooking);
    // Delete the booked slot from the BookedSlot table
    const removed = await prisma.bookedSlot.deleteMany({ where });
    console.log(`cancel-booked-slot removed ${removed.count} row(s)` +
      (scoped ? ` scoped to appointment ${ownedBy}` : ' (unscoped — no appointmentId sent)'));

    res.status(200).json({ message: 'Slot successfully canceled and is now available for rebooking.' });
  } catch (error) {
    console.error('Error cancelling the booked slot:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};
export const updateBookedSlot = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, date, time, userId } = req.body;

    // Validate the request parameters
    if (!doctorId || !date || !time) {
      res.status(400).json({ error: 'Doctor ID, date, and time are required.' });
      return;
    }

    // Check if the slot is already canceled
    const existingBooking = await prisma.bookedSlot.findMany({
      where: {
        doctorId,
        date,
        time,
      },
    });

    if (!existingBooking) {
      res.status(404).json({ error: 'No booking found for the selected slot' });
      return;
    }

    // Update the booked slot to mark it as complete
    // Update the booked slot to mark it as complete
    const updatedBooking = await prisma.bookedSlot.updateMany({
      where: {
        doctorId,
        date,
        time,
      },
      data: {
        complete: true, // Mark the slot as complete
        createdBy: userId, // User ID of the person creating the booking
      },
    });

    res.status(200).json({ updatedBooking, message: 'Slot successfully marked as complete.' });
  } catch (error) {
    console.error('Error updating the booked slot:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
// Create or Update Unavailable Dates for Doctor
export const addUnavailableDates = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, startDate, endDate, userId } = req.body;

    if (!doctorId || !startDate || !endDate) {
      res.status(400).json({ error: 'Doctor ID, start date, and end date are required.' });
      return;
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    // Generate the dates between start and end date
    const unavailableDates = [];
    let currentDate = new Date(start);
    while (currentDate <= end) {
      unavailableDates.push(new Date(currentDate));
      currentDate.setDate(currentDate.getDate() + 1);
    }

    // Delete existing unavailable dates for that range
    await prisma.unavailableDates.deleteMany({
      where: {
        doctorId: Number(doctorId),
        date: {
          gte: start,
          lte: end,
        },
      },
    });

    // Add new unavailable dates
    const unavailableDateEntries = unavailableDates.map((date) => ({
      date,
      doctorId: Number(doctorId),
      createdBy: userId, // User ID of the person creating the unavailable date
    }));

    if (unavailableDateEntries.length > 0) {
      await prisma.unavailableDates.createMany({
        data: unavailableDateEntries,
      });
    }

    const fromDay = istDay(start);
    const toDay = istDay(end);
    await recordDoctorChange(req, {
      action: 'LEAVE_ADDED',
      doctorId: Number(doctorId),
      doctorName: await lookupDoctorName(Number(doctorId)),
      summary: `Unavailable ${dayRangeLabel(fromDay, toDay)}`,
      details: { from: fromDay, to: toDay },
      affectedBookings: await countLiveAppointments(Number(doctorId), fromDay, toDay),
    }, userId);

    res.status(201).json({ message: 'Unavailable dates updated successfully.' });
  } catch (error) {
    console.error('Error adding unavailable dates:', error);
    res.status(500).json({ error: 'An error occurred while updating unavailable dates.' });
  }
};
export const addUnavailableDatesBulk = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorIds, startDate, endDate } = req.body;

    if (!doctorIds || !startDate || !endDate) {
      res.status(400).json({ error: 'Doctor IDs, start date, and end date are required.' });
      return;
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    const unavailableDates = [];
    let current = new Date(start);
    while (current <= end) {
      unavailableDates.push(new Date(current));
      current.setDate(current.getDate() + 1);
    }

    for (const doctorId of doctorIds) {
      await prisma.unavailableDates.deleteMany({
        where: {
          doctorId,
          date: { gte: start, lte: end },
        },
      });

      const newEntries = unavailableDates.map(date => ({ doctorId, date }));
      if (newEntries.length) {
        await prisma.unavailableDates.createMany({ data: newEntries });
      }
    }

    const fromDay = istDay(start);
    const toDay = istDay(end);
    for (const doctorId of doctorIds) {
      await recordDoctorChange(req, {
        action: 'LEAVE_ADDED',
        doctorId: Number(doctorId),
        doctorName: await lookupDoctorName(Number(doctorId)),
        summary: `Unavailable ${dayRangeLabel(fromDay, toDay)}`,
        details: { from: fromDay, to: toDay, bulk: true },
        affectedBookings: await countLiveAppointments(Number(doctorId), fromDay, toDay),
      });
    }

    res.status(200).json({ message: 'Unavailable dates updated for selected doctors.' });
  } catch (error) {
    console.error('Bulk unavailability error:', error);
    res.status(500).json({ error: 'Internal server error.' });
  }
};
export const getBulkFutureBookedSlots = async (req: Request, res: Response) => {
  try {
    const { doctorIds, startDate, endDate } = req.body;

    if (!Array.isArray(doctorIds) || !startDate || !endDate) {
       res.status(400).json({ error: 'Invalid input for fetching future slots' });
       return
    }

    const bookedSlots = await prisma.bookedSlot.findMany({
      where: {
        doctorId: { in: doctorIds },
        date: {
          gte: new Date(startDate).toISOString().split('T')[0], // ✅ Convert to 'YYYY-MM-DD'
          lte: new Date(endDate).toISOString().split('T')[0],
        },
      },
      orderBy: { date: 'asc' },
    });

    res.status(200).json(bookedSlots);
  } catch (error) {
    console.error('Error fetching bulk future slots:', error);
    res.status(500).json({ error: 'Failed to fetch slots' });
  }
};


export const markDatesAsAvailable = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId } = req.params; // Extract doctor ID from request parameters
    const { startDate, endDate } = req.body; // Extract start and end date from request body

    if (!doctorId || !startDate || !endDate) {
      res.status(400).json({ error: 'Doctor ID, start date, and end date are required.' });
      return;
    }

    // Deleting unavailable dates for given doctor and date range
    await prisma.unavailableDates.deleteMany({
      where: {
        doctorId: Number(doctorId),
        date: {
          gte: new Date(startDate),
          lte: new Date(endDate),
        },
      },
    });

    const fromDay = istDay(new Date(startDate));
    const toDay = istDay(new Date(endDate));
    await recordDoctorChange(req, {
      action: 'LEAVE_REMOVED',
      doctorId: Number(doctorId),
      doctorName: await lookupDoctorName(Number(doctorId)),
      summary: `Available again ${dayRangeLabel(fromDay, toDay)}`,
      details: { from: fromDay, to: toDay },
    });

    res.status(200).json({ message: 'Dates marked as available successfully.' });
  } catch (error) {
    console.error('Error marking dates as available:', error);
    res.status(500).json({ error: 'An error occurred while marking dates as available.' });
  }
};


// Get Unavailable Dates for Doctor
export const getUnavailableDates = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId } = req.query;

    if (!doctorId) {
      res.status(400).json({ error: 'Doctor ID is required.' });
      return;
    }

    const unavailableDates = await prisma.unavailableDates.findMany({
      where: {
        doctorId: Number(doctorId),
      },
      select: {
        date: true,
      },
    });

    res.status(200).json(unavailableDates);
  } catch (error) {
    console.error('Error fetching unavailable dates:', error);
    res.status(500).json({ error: 'An error occurred while fetching unavailable dates.' });
  }
};
export const getAvailableDoctors = async (req: Request, res: Response): Promise<void> => {
  try {
    const { date } = req.query;
    if (!date) {
      res.status(400).json({ error: 'Date is required' });
      return;
    }
    const availableDoctors = await resolver.getAvailableDoctors(date as string);
    console.log("available", availableDoctors)
    res.status(200).json(availableDoctors);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
};

export const getAvailableDoctorsCount = async (req: Request, res: Response): Promise<void> => {
  try {
    const { date } = req.query;
    if (!date) {
      res.status(400).json({ error: 'Date is required' });
      return;
    }
    const count = await resolver.getAvailableDoctorsCount(date as string);
    res.status(200).json({ count });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
};
export const addExtraSlot = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId, date, time, userId } = req.body;
    const result = await prisma.extraSlot.create({
      data: {
        doctorId,
        date,
        time,
        createdBy: userId // User ID of the person creating the extra slot
      }
    });
    const extraTimes = Array.isArray(time) ? time.map(String) : [String(time)];
    await recordDoctorChange(req, {
      action: 'EXTRA_SLOTS',
      doctorId: Number(doctorId),
      doctorName: await lookupDoctorName(Number(doctorId)),
      summary: `${extraTimes.length} extra slot${extraTimes.length === 1 ? '' : 's'} on ${dayRangeLabel(String(date), String(date))}`,
      details: { date, times: extraTimes },
    }, userId);
    res.status(200).json({ success: true, result });
  }
  catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }

}
export const getExtraSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const date = req.query.date;
    const doctorId = req.params.id;
    const extraSlots = await prisma.extraSlot.findMany({
      where: {
        doctorId: Number(doctorId),
        date: date as string,
      },
      select: {
        time: true,
      },
    });
    res.status(200).json(extraSlots);
  }
  catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
}

export const getDoctorByUserId = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId } = req.params;
    const extraSlots = await prisma.doctor.findFirst({
      where: { userId: Number(userId) },
    });
    res.status(200).json(extraSlots);
  }
  catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
}

export const updateRoomNo = async (req: Request, res: Response): Promise<void> => {
  try {
    const { doctorId } = req.params;
    const { roomNo } = req.body; // Get roomNo from request body (not params)

    if (!doctorId || !roomNo) {
      res.status(400).json({ error: "Doctor ID and Room Number are required." });
      return;
    }

    const roomBefore = await prisma.doctor.findUnique({ where: { id: Number(doctorId) }, select: { roomNo: true } });
    const updatedDoctor = await prisma.doctor.update({
      where: { id: Number(doctorId) },
      data: {
        roomNo: roomNo, // ✅ Corrected from `date` to `data`
      },
    });

    if ((roomBefore?.roomNo ?? '') !== String(roomNo)) {
      await recordDoctorChange(req, {
        action: 'ROOM_CHANGE',
        doctorId: updatedDoctor.id,
        doctorName: updatedDoctor.name,
        summary: `Room changed to ${roomNo}`,
        changes: [{ field: 'Room', from: roomBefore?.roomNo ?? null, to: String(roomNo) }],
      });
    }

    res.status(200).json({ message: "Room number updated successfully", doctor: updatedDoctor });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "An error occurred" });
  }
};
export const getAllDoctorWithDepartment = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctors = await prisma.doctor.findMany({
      select: {
        id: true,
        name: true,
        departmentId: true,
        departmentName: true,
        userId: true,
        kmcNumber: true,
      }
    });
    

    res.status(200).json(doctors);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
}

export const getFourDoctors = async (req: Request, res: Response): Promise<void> => {
  try{
    const doctors = await prisma.doctor.findMany({
      include: {
        unavailableDates: true,
        availability: true,
      },
    });
        // Sort by name alphabetically, ignoring prefixes
        doctors.sort((a, b) => {
          const nameA = stripPrefix(a.name);
          const nameB = stripPrefix(b.name);
          return nameA.localeCompare(nameB);
        });
    
        // Return only the first 4
        const topDoctors = doctors.slice(0, 4);
        res.status(200).json(topDoctors)
  }
  catch(error){
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
}
const stripPrefix = (name: string) => {
  return name.toLowerCase().replace(/^(dr\.|ms\.|mr\.|brig\.)\s*/i, '');
};

export const getAllDeActiveDoctors = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctors = await prisma.doctor.findMany({
      where: {
        isActive: false, // Filter for inactive doctors
      },
      include: {
        department: true, // Include department details
      },
    });

    res.status(200).json(doctors);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'An error occurred' });
  }
}
export const getDoctorsByDepartment = async (req: Request, res: Response): Promise<void> => {
  try {
    const departmentId = Number(req.params.departmentId);
    if (!Number.isFinite(departmentId)) {
      res.status(400).json({ error: "Invalid departmentId" });
      return;
    }



    const doctors = await prisma.doctor.findMany({
      where: {
        departmentId,
        isActive: true,                           // always active only
      },
      select: { id: true, name: true },           // only id + name
      orderBy: { name: "asc" },
    });

    res.status(200).json(doctors);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "An error occurred" });
  }
};

export const deactivateDoctor = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid doctor ID' });
      return;
    }
    const updated = await prisma.$transaction(async (tx) => {
      const doctor = await tx.doctor.update({
        where: { id },
        data: { isActive: false },
      });
      if (doctor.userId) {
        await tx.user.update({
          where: { id: doctor.userId },
          data: { isActive: false },
        });
      }
      return doctor;
    });
    // Live bookings from today onwards that the desk now has to move.
    const today = istDay(new Date());
    await recordDoctorChange(req, {
      action: 'DEACTIVATE',
      doctorId: updated.id,
      doctorName: updated.name,
      summary: 'Deactivated — stop booking',
      affectedBookings: await countLiveAppointments(updated.id, today, '9999-12-31'),
    });
    res.status(200).json(updated);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};

export const activateDoctor = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid doctor ID' });
      return;
    }
    const updated = await prisma.$transaction(async (tx) => {
      const doctor = await tx.doctor.update({
        where: { id },
        data: { isActive: true },
      });
      if (doctor.userId) {
        await tx.user.update({
          where: { id: doctor.userId },
          data: { isActive: true },
        });
      }
      return doctor;
    });
    await recordDoctorChange(req, {
      action: 'ACTIVATE',
      doctorId: updated.id,
      doctorName: updated.name,
      summary: 'Reactivated — available for booking',
    });
    res.status(200).json(updated);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
  }
};

// --- DEPRECATED: replaced by saveFileToStorage (local-file-store). Kept for
// reference / rollback. Re-enable the basic-ftp import + FTP_CONFIG above to use.
// async function uploadToFTP(localFilePath: string, remoteFilePath: string) {
//   const client = new Client();
//   client.ftp.verbose = false;
//   try {
//     await client.access(FTP_CONFIG);
//     console.log("✅ Connected to FTP Server");
//     await client.ensureDir("/public_html/docminds/doctor_signs");
//     await client.uploadFrom(localFilePath, remoteFilePath);
//     console.log(`✅ Uploaded file to: ${remoteFilePath}`);
//     await client.close();
//   } catch (error) {
//     console.error("❌ FTP Upload Error:", error);
//     throw error;
//   }
// }

// 🚀 Controller to upload doctor's signature
export const uploadDoctorSignature = async (req: Request, res: Response) => {
  try {
    const { doctorId } = req.params;
    if (!doctorId) {
       res.status(400).json({ error: "Doctor ID is required" });
       return;
    }
    const tmpDir = path.join(__dirname, "../../tmp"); // absolute path
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true });
    }
    if (!/^\d+$/.test(String(doctorId))) {
       res.status(400).json({ error: "Invalid doctor ID" });
       return;
    }
    const form = formidable({
      uploadDir:tmpDir, // temp folder
      keepExtensions: false,
      multiples: false, // only one image
      maxFileSize: 2 * 1024 * 1024,
    });

    form.parse(req, async (err, fields, files) => {
      if (err) {
        console.error("❌ Formidable Parse Error:", err);
         res.status(500).json({ error: err.message });
         return;
      }

      const file = Array.isArray(files.file) ? files.file[0] : files.file;
      if (!file) {
         res.status(400).json({ error: "No signature image uploaded" });
         return;
      }

      const tempFilePath = file.filepath;
      // Type from the file's bytes, never the client's filename — /files is
      // public, so an .html/.js upload would be served from our domain.
      // PNG/JPEG only: pdfkit embeds the signature in prescriptions/summaries.
      const type = allowedType(fs.readFileSync(tempFilePath), ['image/png', 'image/jpeg']);
      if (!type) {
        fs.promises.unlink(tempFilePath).catch(() => {});
        res.status(400).json({ error: "Signature must be a PNG or JPEG image" });
        return;
      }
      const fileName = sanitizeFileName(`doctor_${doctorId}_${randomToken()}${EXT_FOR_TYPE[type]}`);

      // --- DEPRECATED FTP upload (kept for reference) ---
      // const remoteFilePath = `/public_html/docminds/doctor_signs/${fileName}`;
      // await uploadToFTP(tempFilePath, remoteFilePath);
      // const fileUrl = `https://docminds.inventionminds.com/doctor_signs/${fileName}`;
      // fs.unlinkSync(tempFilePath);

      // 1️⃣ Store on the API server; serve via /files. saveFileToStorage copies
      //    the temp file then removes it.
      const stored = saveFileToStorage(tempFilePath, 'doctor_signs', fileName);
      const fileUrl = stored.relativeUrl;

      // 4️⃣ Update doctor record
      const updatedDoctor = await prisma.doctor.update({
        where: { id: Number(doctorId) },
        data: { signUrl: fileUrl },
      });

      // 5️⃣ Respond
       res.status(200).json({
        success: true,
        message: "Doctor signature uploaded successfully",
        fileUrl,
        doctor: updatedDoctor,
      });
      return
    });
  } catch (error: any) {
    console.error("❌ Upload Doctor Signature Error:", error);
     res.status(500).json({ error: "Failed to upload doctor signature" });
     return
  }
};