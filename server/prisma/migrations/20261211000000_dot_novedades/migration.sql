-- CreateTable
CREATE TABLE `DotNovedad` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `companyId` INTEGER NOT NULL,
    `tipo` VARCHAR(40) NOT NULL,
    `branchId` INTEGER NULL,
    `datos` JSON NOT NULL,
    `dedupeKey` VARCHAR(191) NOT NULL,
    `urgente` BOOLEAN NOT NULL,
    `agrupada` BOOLEAN NOT NULL DEFAULT false,
    `creadoEn` DATETIME(3) NOT NULL,
    `visibleDesde` DATETIME(3) NOT NULL,
    `venceEn` DATETIME(3) NULL,

    INDEX `DotNovedad_companyId_visibleDesde_id_idx`(`companyId`, `visibleDesde`, `id`),
    INDEX `DotNovedad_companyId_tipo_branchId_creadoEn_idx`(`companyId`, `tipo`, `branchId`, `creadoEn`),
    INDEX `DotNovedad_creadoEn_idx`(`creadoEn`),
    UNIQUE INDEX `DotNovedad_companyId_dedupeKey_key`(`companyId`, `dedupeKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DotNovedadEntrega` (
    `novedadId` INTEGER NOT NULL,
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `entregas` INTEGER NOT NULL DEFAULT 0,
    `primeraEn` DATETIME(3) NOT NULL,
    `ultimaEn` DATETIME(3) NOT NULL,
    `cerradaEn` DATETIME(3) NULL,
    `cierre` VARCHAR(12) NULL,

    INDEX `DotNovedadEntrega_userId_cerradaEn_idx`(`userId`, `cerradaEn`),
    PRIMARY KEY (`novedadId`, `userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DotDetectorEstado` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `companyId` INTEGER NOT NULL,
    `clave` VARCHAR(191) NOT NULL,
    `activo` BOOLEAN NOT NULL DEFAULT false,
    `episodio` INTEGER NOT NULL DEFAULT 0,
    `fecha` CHAR(10) NULL,
    `cambioEn` DATETIME(3) NULL,
    `valor` JSON NULL,
    `actualizadoEn` DATETIME(3) NOT NULL,

    INDEX `DotDetectorEstado_actualizadoEn_idx`(`actualizadoEn`),
    UNIQUE INDEX `DotDetectorEstado_companyId_clave_key`(`companyId`, `clave`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DotNovedadesLector` (
    `userId` INTEGER NOT NULL,
    `companyId` INTEGER NOT NULL,
    `leidoEn` DATETIME(3) NOT NULL,
    `confirmadoEn` DATETIME(3) NULL,

    INDEX `DotNovedadesLector_companyId_leidoEn_idx`(`companyId`, `leidoEn`),
    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `DotNovedad` ADD CONSTRAINT `DotNovedad_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotNovedadEntrega` ADD CONSTRAINT `DotNovedadEntrega_novedadId_fkey` FOREIGN KEY (`novedadId`) REFERENCES `DotNovedad`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotNovedadEntrega` ADD CONSTRAINT `DotNovedadEntrega_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotDetectorEstado` ADD CONSTRAINT `DotDetectorEstado_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotNovedadesLector` ADD CONSTRAINT `DotNovedadesLector_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DotNovedadesLector` ADD CONSTRAINT `DotNovedadesLector_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

