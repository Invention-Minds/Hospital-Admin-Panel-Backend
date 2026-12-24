-- Today-only room override and doctor-level "End consultation" on the daily arrival row.
ALTER TABLE `DoctorAttendance`
  ADD COLUMN `roomNo` VARCHAR(191) NULL,
  ADD COLUMN `endedAt` DATETIME(3) NULL,
  ADD COLUMN `endedBy` VARCHAR(191) NULL;
