const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const config = require('../config');
const User = require('../models/User');

async function seed() {
  await mongoose.connect(config.mongoUri);
  const accounts = [
    { userId: 'CV-1001', name: 'Demo Sender', email: 'sender@ciphervault.local', password: 'CipherVault!Sender1', role: 'user' },
    { userId: 'CV-1002', name: 'Demo Receiver', email: 'receiver@ciphervault.local', password: 'CipherVault!Receiver1', role: 'user' },
    { userId: 'CV-1003', name: 'Demo Admin', email: 'admin@ciphervault.local', password: 'CipherVault!Admin1', role: 'admin' },
  ];

  for (const account of accounts) {
    const existing = await User.findOne({ email: account.email });
    if (existing) {
      if (!existing.userId) {
        existing.userId = account.userId;
        await existing.save();
      }
      console.log(`Exists: ${account.email}`);
      continue;
    }
    const passwordHash = await User.hashPassword(account.password);
    await User.create({
      userId: account.userId,
      name: account.name,
      email: account.email,
      passwordHash,
      role: account.role,
      mfaEnabled: false,
    });
    console.log(`Created: ${account.email}`);
  }

  await mongoose.disconnect();
  console.log('Seed complete');
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
