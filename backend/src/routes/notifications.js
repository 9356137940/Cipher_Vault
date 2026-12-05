const express = require('express');
const Notification = require('../models/Notification');
const { authenticate } = require('../middleware/auth');
const { success } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../utils/errors');

const router = express.Router();

function toSafeJSON(n) {
  return {
    id: n._id,
    packageId: n.packageId,
    eventId: n.eventId,
    type: n.type,
    severity: n.severity,
    title: n.title,
    message: n.message,
    documentName: n.documentName,
    actorUserId: n.actorUserId,
    actorName: n.actorName,
    reason: n.reason,
    read: n.read,
    timestamp: n.timestamp,
  };
}

router.get('/', authenticate, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const filter = { recipientId: req.user._id };
    if (req.query.unreadOnly === 'true') filter.read = false;

    const [notifications, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ timestamp: -1 }).limit(limit).lean(),
      Notification.countDocuments({ recipientId: req.user._id, read: false }),
    ]);

    return success(res, {
      message: 'OK',
      data: {
        notifications: notifications.map(toSafeJSON),
        unreadCount,
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/read', authenticate, async (req, res, next) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipientId: req.user._id },
      { $set: { read: true } },
      { new: true }
    ).lean();
    if (!notification) {
      throw new AppError('Notification not found', { statusCode: 404, errorCode: ERROR_CODES.NOT_FOUND });
    }
    return success(res, {
      message: 'Notification marked as read',
      data: { notification: toSafeJSON(notification) },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/read-all', authenticate, async (req, res, next) => {
  try {
    const result = await Notification.updateMany(
      { recipientId: req.user._id, read: false },
      { $set: { read: true } }
    );
    return success(res, {
      message: 'Notifications marked as read',
      data: { updated: result.modifiedCount },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
