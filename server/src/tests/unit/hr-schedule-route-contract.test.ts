import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from '@jest/globals';

describe('HR schedule route contract', () => {
    const routes = fs.readFileSync(path.resolve(__dirname, '../../routes/hr-schedule.routes.ts'), 'utf8');
    const controller = fs.readFileSync(path.resolve(__dirname, '../../controllers/hr-schedule.controller.ts'), 'utf8');

    it('exposes owner and self schedule workflows with explicit permissions', () => {
        expect(routes).toContain("requirePermission('hr.schedule.read', ROLES.SUPERADMIN)");
        expect(routes).toContain("requirePermission('hr.schedule.manage', ROLES.SUPERADMIN)");
        expect(routes).toContain("requirePermission('hr.schedule.publish', ROLES.SUPERADMIN)");
        expect(routes).toContain("requirePermission('hr.schedule.self'");
        expect(routes).toContain("router.put('/schedules/:id'");
        expect(routes).toContain("router.get('/me/schedule'");
        expect(routes).toContain("router.get('/team/schedule'");
        expect(routes).toContain("router.get('/schedules/lookups', ownerRead");
        expect(routes).toContain("router.get('/holidays'");
    });

    it('registers the paged roster before /schedules/:id and the per-shift draft mutations', () => {
        expect(routes.indexOf("router.get('/schedules/roster', ownerRead")).toBeGreaterThan(-1);
        expect(routes.indexOf("router.get('/schedules/roster'")).toBeLessThan(routes.indexOf("router.get('/schedules/:id'"));
        expect(routes).toContain("pageSize: { type: 'number', integer: true, min: 1, max: 100 }");
        expect(routes).toContain("router.post('/schedules/:id/shifts/add', ownerManage, allowHrBodyFields(['expectedRevision', 'shift'])");
        expect(routes).toContain("router.put('/schedules/:id/shifts/:shiftId', ownerManage, allowHrBodyFields(['expectedRevision', 'shift'])");
        expect(routes).toContain("router.delete('/schedules/:id/shifts/:shiftId', ownerManage");
        expect(routes).toContain("allowHrBodyFields(['weekStart', 'notes', 'shifts', 'seedFromPublished'])");
        expect(routes).toContain("router.put('/schedules/:id/shifts', ...replaceSchedule)");
        expect(routes).toContain("router.get('/schedules/lookups/users', ownerRead");
        expect(routes.indexOf("router.get('/schedules/lookups/users'")).toBeLessThan(routes.indexOf("router.get('/schedules/:id'"));
        expect(routes).toContain("includeUsers: { type: 'boolean' }");
    });

    it('never accepts companyId from a privileged DTO body', () => {
        expect(routes).not.toMatch(/allowHrBodyFields\([^)]*companyId/);
    });

    it('returns the team endpoint with an explicit collection contract', () => {
        expect(controller).toContain('schedules: schedule ? [schedule] : []');
        expect(controller).toContain('conflicts: []');
        expect(controller).toContain('holidays: []');
    });
});
