-- CreateTable
CREATE TABLE `HospitalUnitExecutive` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `unitId` INTEGER NOT NULL,
    `userId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `HospitalUnitExecutive_userId_idx`(`userId`),
    UNIQUE INDEX `HospitalUnitExecutive_unitId_userId_key`(`unitId`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `HospitalUnitExecutive` ADD CONSTRAINT `HospitalUnitExecutive_unitId_fkey` FOREIGN KEY (`unitId`) REFERENCES `HospitalUnit`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
