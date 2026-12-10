import { Prisma } from '@prisma/client';
import prisma from '../../../utils/prisma';
import { tocarLector } from '../../../dot-connector/novedades/repo';

const T = new Date('2026-12-10T15:00:00.000Z');
const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint', { code: 'P2002', clientVersion: 'x' });

describe('tocarLector', () => {
    it('upsert con la empresa también en el update', async () => {
        const upsert = jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockResolvedValue({} as never);
        await tocarLector(7, 5, T, 'leidoEn');
        expect(upsert).toHaveBeenCalledWith({
            where: { userId: 7 },
            create: { userId: 7, companyId: 5, leidoEn: T, confirmadoEn: null },
            update: { companyId: 5, leidoEn: T },
        });
    });

    it('dos primeras lecturas simultáneas (P2002) → reintenta como update y actualiza también companyId', async () => {
        jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockRejectedValue(p2002());
        const update = jest.spyOn(prisma.dotNovedadesLector, 'update').mockResolvedValue({} as never);
        await expect(tocarLector(7, 5, T, 'confirmadoEn')).resolves.toBeUndefined();
        expect(update).toHaveBeenCalledWith({ where: { userId: 7 }, data: { companyId: 5, confirmadoEn: T } });
    });

    it('otro error se propaga', async () => {
        jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockRejectedValue(new Error('boom'));
        const update = jest.spyOn(prisma.dotNovedadesLector, 'update').mockResolvedValue({} as never);
        await expect(tocarLector(7, 5, T, 'leidoEn')).rejects.toThrow('boom');
        expect(update).not.toHaveBeenCalled();
    });
});
