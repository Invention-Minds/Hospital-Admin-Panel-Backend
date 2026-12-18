-- AlterTable
ALTER TABLE `Doctor` ADD COLUMN `isResearchDoctor` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `researchEnabledAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `isResearchCommittee` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `ResearchCase` (
    `id` VARCHAR(191) NOT NULL,
    `doctorId` INTEGER NOT NULL,
    `patientKey` VARCHAR(191) NOT NULL,
    `department` VARCHAR(191) NULL,
    `ageBand` VARCHAR(191) NULL,
    `gender` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'ONGOING',
    `outcome` VARCHAR(191) NULL,
    `closeReason` VARCHAR(191) NULL,
    `startedAt` DATETIME(3) NOT NULL,
    `lastVisitAt` DATETIME(3) NOT NULL,
    `nextDueAt` DATETIME(3) NULL,
    `closedAt` DATETIME(3) NULL,
    `visitCount` INTEGER NOT NULL DEFAULT 1,
    `title` VARCHAR(300) NULL,
    `diagnosisText` TEXT NULL,
    `icdCodes` TEXT NULL,
    `icdSuggestions` TEXT NULL,
    `sections` LONGTEXT NULL,
    `aiStatus` VARCHAR(191) NOT NULL DEFAULT 'NONE',
    `aiDraftedAt` DATETIME(3) NULL,
    `aiModel` VARCHAR(191) NULL,
    `aiError` TEXT NULL,
    `finalizedAt` DATETIME(3) NULL,
    `finalizedById` INTEGER NULL,
    `dismissedAt` DATETIME(3) NULL,
    `dismissedById` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `updatedById` INTEGER NULL,

    INDEX `ResearchCase_doctorId_status_idx`(`doctorId`, `status`),
    INDEX `ResearchCase_status_idx`(`status`),
    INDEX `ResearchCase_patientKey_idx`(`patientKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ResearchCaseEncounter` (
    `id` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `sourceType` VARCHAR(191) NOT NULL,
    `sourceId` VARCHAR(191) NOT NULL,
    `occurredAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ResearchCaseEncounter_caseId_idx`(`caseId`),
    UNIQUE INDEX `ResearchCaseEncounter_sourceType_sourceId_key`(`sourceType`, `sourceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ResearchCaseEncounter` ADD CONSTRAINT `ResearchCaseEncounter_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `ResearchCase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
