const express = require('express');
const TransferEvent = require('../models/TransferEvent');
const { authenticate, requireRole } = require('../middleware/auth');
const { success } = require('../utils/response');

const router = express.Router();

router.get('/', authenticate, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 200);

    // Non-admins only see events they caused or packages they own
    let events;
    if (req.user.role === 'admin') {
      events = await TransferEvent.find({}).sort({ timestamp: -1 }).limit(limit).lean();
    } else {
      const DocumentPackage = require('../models/DocumentPackage');
      const owned = await DocumentPackage.find({ senderId: req.user._id }).select('_id').lean();
      const ownedIds = owned.map((p) => p._id);
      events = await TransferEvent.find({
        $or: [{ actorId: req.user._id }, { packageId: { $in: ownedIds } }],
      })
        .sort({ timestamp: -1 })
        .limit(limit)
        .lean();
    }

    const User = require('../models/User');
    const actorIds = [...new Set(events.map((e) => e.actorId).filter(Boolean).map(String))];
    const actors = await User.find({ _id: { $in: actorIds } }).select('userId name email').lean();
    const actorById = new Map(actors.map((u) => [String(u._id), u]));

    return success(res, {
      message: 'OK',
      data: {
        events: events.map((e) => {
          const actor = e.actorId ? actorById.get(String(e.actorId)) : null;
          return {
            id: e._id,
            packageId: e.packageId,
            actorId: e.actorId,
            actorUserId: actor?.userId || null,
            actorName: actor?.name || null,
            actorEmail: actor?.email || null,
            eventType: e.eventType,
            success: e.success,
            reason: e.reason,
            metadata: e.metadata,
            ipAddress: e.ipAddress,
            timestamp: e.timestamp,
            location: e.location,
          };
        }),
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/admin', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const events = await TransferEvent.find({}).sort({ timestamp: -1 }).limit(200).lean();
    return success(res, { message: 'OK', data: { events }, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
