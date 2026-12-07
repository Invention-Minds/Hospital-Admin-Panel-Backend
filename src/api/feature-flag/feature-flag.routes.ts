import express from 'express';
import { authenticateToken } from '../../middleware/middleware';
import { requireRole } from '../../middleware/require-role';
import { listFlags, getFlag, createFlag, updateFlag } from './feature-flag.controller';

const router = express.Router();

router.get('/', authenticateToken, listFlags);
router.get('/:flagKey', authenticateToken, getFlag);
// Flags change system behaviour — super_admin only (was any sub_admin, i.e.
// reception and nurses).
const superAdminOnly = requireRole({ roles: [] });
router.post('/', authenticateToken, superAdminOnly, createFlag);
router.patch('/:flagKey', authenticateToken, superAdminOnly, updateFlag);

export default router;
