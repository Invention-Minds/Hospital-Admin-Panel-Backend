-- CreateTable
CREATE TABLE `HmisInboundEvent` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `eventId` VARCHAR(191) NULL,
    `eventType` VARCHAR(64) NULL,
    `eventTime` DATETIME(3) NULL,
    `sequenceNo` BIGINT NULL,
    `recordType` VARCHAR(32) NULL,
    `recordKey` VARCHAR(191) NULL,
    `prn` VARCHAR(64) NULL,
    `visitNo` VARCHAR(64) NULL,
    `status` VARCHAR(16) NOT NULL,
    `errors` TEXT NULL,
    `warnings` TEXT NULL,
    `payload` LONGTEXT NOT NULL,
    `duplicateCount` INTEGER NOT NULL DEFAULT 0,
    `lastDuplicateAt` DATETIME(3) NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `HmisInboundEvent_eventId_key`(`eventId`),
    INDEX `HmisInboundEvent_eventType_idx`(`eventType`),
    INDEX `HmisInboundEvent_status_idx`(`status`),
    INDEX `HmisInboundEvent_prn_idx`(`prn`),
    INDEX `HmisInboundEvent_visitNo_idx`(`visitNo`),
    INDEX `HmisInboundEvent_recordType_recordKey_sequenceNo_idx`(`recordType`, `recordKey`, `sequenceNo`),
    INDEX `HmisInboundEvent_receivedAt_idx`(`receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
