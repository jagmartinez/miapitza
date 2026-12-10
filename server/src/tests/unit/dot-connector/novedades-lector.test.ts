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
            create: { userId: 7, companyId: 5, leidoEn: T },
            update: { companyId: 5, leidoEn: T },
        });
    });

    it('dos primeras lecturas simultáneas (P2002) → reintenta como update y actualiza también companyId', async () => {
        jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockRejectedValue(p2002());
        const update = jest.spyOn(prisma.dotNovedadesLector, 'update').mockResolvedValue({} as never);
        await expect(tocarLector(7, 5, T, 'leidoEn')).resolves.toBeUndefined();
        expect(update).toHaveBeenCalledWith({ where: { userId: 7 }, data: { companyId: 5, leidoEn: T } });
    });

    it('confirmar como primera llamada no crea un lector (no cuenta como lectura); solo anota confirmadoEn si existe', async () => {
        const upsert = jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockResolvedValue({} as never);
        const create = jest.spyOn(prisma.dotNovedadesLector, 'create').mockResolvedValue({} as never);
        const many = jest.spyOn(prisma.dotNovedadesLector, 'updateMany').mockResolvedValue({ count: 0 } as never);
        await tocarLector(7, 5, T, 'confirmadoEn');
        expect(upsert).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(many).toHaveBeenCalledWith({ where: { userId: 7 }, data: { companyId: 5, confirmadoEn: T } });
    });

    it('otro error se propaga', async () => {
        jest.spyOn(prisma.dotNovedadesLector, 'upsert').mockRejectedValue(new Error('boom'));
        const update = jest.spyOn(prisma.dotNovedadesLector, 'update').mockResolvedValue({} as never);
        await expect(tocarLector(7, 5, T, 'leidoEn')).rejects.toThrow('boom');
        expect(update).not.toHaveBeenCalled();
    });
});
