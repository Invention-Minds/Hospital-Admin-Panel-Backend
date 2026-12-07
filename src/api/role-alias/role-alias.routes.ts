import express from 'express';
import { listAliases, createAlias, updateAlias, deleteAlias } from './role-alias.controller';
import { authenticateToken } from '../../middleware/middleware';
import { requireRole } from '../../middleware/require-role';

const router = express.Router();

router.get('/', authenticateToken, listAliases);
// Aliases decide who receives critical / incident / complaint alerts —
// changing them is admin-only (it had no role check at all).
const adminOnly = requireRole({ roles: ['admin'] });
router.post('/', authenticateToken, adminOnly, createAlias);
router.put('/:id', authenticateToken, adminOnly, updateAlias);
router.delete('/:id', authenticateToken, adminOnly, deleteAlias);

export default router;
