const express = require('express');
require('dotenv').config();
const mongoose = require('mongoose');
const cors = require('cors');
const bodyParser = require('body-parser');
const compression = require('compression');
const path = require('path');
const { generateCashierCode } = require('./verifyCode'); // your custom helper

const app = express();
const PORT = process.env.PORT || 5000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

/* ====================
   📌 MIDDLEWARE
==================== */
app.use(cors());
app.use(compression());  // ⚡ Gzip all responses — ~70% size reduction
app.use(express.json());
app.use(bodyParser.json());

/* ====================
   📌 STATIC FILES
==================== */
// Check if 'frontend' directory exists (it will in local dev, but not in Vercel backend deployment)
const fs = require('fs');
const FRONTEND_DIR = path.join(__dirname, '../frontend');
const hasFrontend = fs.existsSync(FRONTEND_DIR);

if (hasFrontend) {
  app.use(express.static(FRONTEND_DIR));
  // Default route → CustomerLogin.html
  app.get('/', (req, res) => {
    res.sendFile(path.join(FRONTEND_DIR, 'CustomerLogin.html'));
  });
} else {
  // Production / Backend-only mode
  app.get('/', (req, res) => {
    res.send({
      message: "✅ Smart Cart Backend is Running",
      info: "Frontend is hosted separately.",
      status: "active"
    });
  });
}

/* ====================
   📌 DATABASE — Optimized Connection Pool
==================== */
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/smartcart', {
  maxPoolSize: 20,                  // ⚡ 20 concurrent connections (vs default 5)
  minPoolSize: 5,                   // ⚡ Keep 5 warm connections ready
  socketTimeoutMS: 30000,           // Close idle sockets after 30s
  serverSelectionTimeoutMS: 5000    // Fail fast if server unreachable
})
  .then(() => console.log('✅ MongoDB connected (pool: 20)'))
  .catch(err => console.error('❌ MongoDB error:', err));

/* ====================
   📌 IN-MEMORY CACHE (WhatsApp-style)
==================== */
const cache = new Map();

function getCache(key, ttlMs = 60000) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.ts < ttlMs) return entry.data;
  return null;
}

function setCache(key, data) {
  cache.set(key, { data, ts: Date.now() });
}

function invalidateCache(key) {
  cache.delete(key);
}

/* ====================
   📌 PAGINATION HELPER
==================== */
function getPagination(req, defaultLimit = 50) {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || defaultLimit));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

/* ====================
   📌 MODELS — With Indexes ⚡
==================== */

// Product Schema
const productSchema = new mongoose.Schema({
  barcode: { type: String, required: true, unique: true },
  name: String,
  price: Number,
});
productSchema.index({ name: 1 });  // ⚡ Sort by name
const Product = mongoose.model('Product', productSchema);

// Admin Schema
const adminSchema = new mongoose.Schema({
  email: String,
  password: String
});
adminSchema.index({ email: 1, password: 1 });  // ⚡ Compound index for login lookup
const Admin = mongoose.model('Admin', adminSchema);

// Customer Schema
const customerSchema = new mongoose.Schema({
  name: String,
  mobile: String,
  email: String
}, { timestamps: true });
customerSchema.index({ mobile: 1 }, { unique: true });  // ⚡ Upsert by mobile
customerSchema.index({ createdAt: -1 });                 // ⚡ Sort by newest
const Customer = mongoose.model('Customer', customerSchema);

// Purchase Schema
const purchaseSchema = new mongoose.Schema({
  name: String,
  mobile: String,
  email: String,
  products: [
    { barcode: String, name: String, price: Number, quantity: Number }
  ],
  paymentMethod: String,
  cashierCode: String,
  date: { type: Date, default: Date.now }
});
purchaseSchema.index({ date: -1 });                      // ⚡ Sort by date
purchaseSchema.index({ paymentMethod: 1, date: -1 });    // ⚡ Filter + sort
const Purchase = mongoose.model('Purchase', purchaseSchema);

// Cash Intent Schema
const cashIntentSchema = new mongoose.Schema({
  name: String,
  mobile: String,
  cashierCode: String,
  date: { type: Date, default: Date.now },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 15 * 60 * 1000) }
});
cashIntentSchema.index({ mobile: 1, cashierCode: 1 });   // ⚡ Verify lookup
cashIntentSchema.index({ date: -1 });                     // ⚡ Sort by date
cashIntentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // ⚡ TTL auto-delete
const CashIntent = mongoose.model('CashIntent', cashIntentSchema);

// Cashier Code History Schema
const cashierCodeHistorySchema = new mongoose.Schema({
  cashierCode: String,
  mobile: String,
  verified: { type: Boolean, default: false },
  verifiedAt: Date,
  createdAt: { type: Date, default: Date.now }
});
cashierCodeHistorySchema.index({ mobile: 1, cashierCode: 1 }); // ⚡ Verify lookup
cashierCodeHistorySchema.index({ createdAt: -1 });              // ⚡ Sort by newest
const CashierCodeHistory = mongoose.model('CashierCodeHistory', cashierCodeHistorySchema);

/* ====================
   📌 ROUTES — Optimized Queries ⚡
==================== */

// ──────────── Product APIs ────────────

app.post('/product', async (req, res) => {
  const { barcode, name, price } = req.body;
  if (!barcode || !name || !price) return res.status(400).json({ success: false, message: "Fields missing" });

  try {
    const existing = await Product.findOne({ barcode }).lean();
    if (existing) return res.status(400).json({ success: false, message: "Barcode already exists" });

    await Product.create({ barcode, name, price });
    invalidateCache('products');  // ⚡ Bust cache on mutation
    res.json({ success: true, message: 'Product added' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/products', async (req, res) => {
  try {
    // ⚡ Serve from cache if available (60s TTL)
    const cached = getCache('products');
    if (cached) return res.json(cached);

    const { skip, limit } = getPagination(req);
    const products = await Product.find({}, 'barcode name price')
      .sort({ name: 1 })
      .skip(skip)
      .limit(limit)
      .lean();

    setCache('products', products);
    res.json(products);
  } catch (err) {
    res.status(500).json([]);
  }
});

app.get('/product/:barcode', async (req, res) => {
  try {
    const product = await Product.findOne({ barcode: req.params.barcode }).lean();
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json(product);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/product/id/:id', async (req, res) => {
  try {
    const product = await Product.findById(req.params.id).lean();
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json(product);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put('/product/:id', async (req, res) => {
  const { name, price } = req.body;
  if (!name || !price) return res.status(400).json({ success: false, message: "Fields missing" });

  try {
    await Product.findByIdAndUpdate(req.params.id, { name, price });
    invalidateCache('products');  // ⚡ Bust cache on mutation
    res.json({ success: true, message: 'Product updated' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/product/:id', async (req, res) => {
  try {
    await Product.findByIdAndDelete(req.params.id);
    invalidateCache('products');  // ⚡ Bust cache on mutation
    res.json({ success: true, message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ──────────── Admin Login ────────────

app.post('/admin/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const admin = await Admin.findOne({ email, password }).lean();
    if (admin) res.json({ success: true, message: 'Login successful' });
    else res.status(401).json({ success: false, message: 'Invalid email or password' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ──────────── Customers API ────────────

app.post('/customer', async (req, res) => {
  const { name, mobile, email } = req.body;
  if (!name || !mobile || !email) return res.status(400).json({ success: false, message: "Missing fields" });

  try {
    await Customer.findOneAndUpdate({ mobile }, { name, mobile, email }, { upsert: true, new: true });
    res.json({ success: true, message: 'Customer saved' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Database error' });
  }
});

app.get('/customers', async (req, res) => {
  try {
    const { skip, limit } = getPagination(req);
    const customers = await Customer.find({}, 'name mobile email createdAt')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(customers);
  } catch (err) {
    res.status(500).json([]);
  }
});

// ──────────── Purchases API ────────────

app.post('/purchase', async (req, res) => {
  const { name, mobile, email, products, paymentMethod, cashierCode } = req.body;
  if (!name || !mobile || !products || !paymentMethod) return res.status(400).json({ success: false, message: "Missing fields" });

  try {
    const purchase = new Purchase({ name, mobile, email, products, paymentMethod, cashierCode });
    if (paymentMethod === 'cash') await CashIntent.deleteOne({ mobile });
    await purchase.save();
    res.json({ success: true, message: 'Purchase saved' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Error saving purchase' });
  }
});

app.get('/purchase-history', async (req, res) => {
  try {
    // Check if 'date' query param exists (format: YYYY-MM-DD)
    const { date, skip, limit } = req.query;
    let query = {};

    if (date) {
      const start = new Date(date);
      const end = new Date(date);
      end.setDate(end.getDate() + 1);
      query.date = { $gte: start, $lt: end };
    }

    const { skip: querySkip, limit: queryLimit } = getPagination({ query: { skip, limit } });

    const history = await Purchase.find(query)
      .sort({ date: -1 })
      .skip(querySkip)
      .limit(queryLimit)
      .lean();
    res.json(history);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching history' });
  }
});

app.get('/purchases/customer/:mobile', async (req, res) => {
  try {
    const { mobile } = req.params;
    const { skip, limit } = getPagination(req);
    const history = await Purchase.find({ mobile })
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(history);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching customer history' });
  }
});

app.put('/purchase/:id/remove-product', async (req, res) => {
  try {
    const { id } = req.params;
    const { barcode } = req.body;

    const purchase = await Purchase.findById(id);
    if (!purchase) return res.status(404).json({ success: false, message: 'Purchase not found' });

    // Find the index of the product to remove
    const productIndex = purchase.products.findIndex(p => p.barcode === barcode);
    if (productIndex === -1) {
      return res.status(404).json({ success: false, message: 'Product not found in this purchase' });
    }

    // Remove the product
    purchase.products.splice(productIndex, 1);

    // If no products left, maybe delete purchase? For now, we keep empty purchase or delete it.
    // Let's decide to keep it but unrelated logic might need to handle empty products.
    // Actually, if a purchase has 0 products, it's effectively cancelled.
    if (purchase.products.length === 0) {
      await Purchase.findByIdAndDelete(id);
      return res.json({ success: true, message: 'Purchase deleted (no products left)', purchase: null });
    }

    await purchase.save();
    res.json({ success: true, message: 'Product removed', purchase });

  } catch (err) {
    res.status(500).json({ success: false, message: 'Error removing product' });
  }
});

app.get('/purchases/cash', async (req, res) => {
  try {
    const { skip, limit } = getPagination(req);
    const data = await Purchase.find({ paymentMethod: 'cash' })
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching cash purchases' });
  }
});

app.get('/purchases/online', async (req, res) => {
  try {
    const { skip, limit } = getPagination(req);
    const data = await Purchase.find({ paymentMethod: 'online' })
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching online purchases' });
  }
});

// ──────────── Cash Intent APIs ────────────

app.post('/cash-intent', async (req, res) => {
  const { name, mobile } = req.body;
  if (!name || !mobile) return res.status(400).json({ success: false, message: "Missing fields" });

  const cashierCode = generateCashierCode();
  try {
    await CashIntent.findOneAndUpdate(
      { mobile },
      { name, mobile, cashierCode, date: new Date(), expiresAt: new Date(Date.now() + 15 * 60 * 1000) },
      { upsert: true, new: true }
    );
    await CashierCodeHistory.create({ cashierCode, mobile });
    res.json({ success: true, cashierCode });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Error saving cash intent' });
  }
});

app.get('/cash-intents', async (req, res) => {
  try {
    const { skip, limit } = getPagination(req);
    const intents = await CashIntent.find()
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(intents);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching intents' });
  }
});

// ──────────── Verify Cashier Code ────────────

app.post('/verify-cashier-code', async (req, res) => {
  const { mobile, cashierCode } = req.body;
  try {
    const intent = await CashIntent.findOne({ mobile, cashierCode }).lean();
    if (!intent) return res.status(401).json({ success: false, message: 'Invalid code' });

    if (new Date() > intent.expiresAt) {
      await CashIntent.deleteOne({ mobile });
      return res.status(401).json({ success: false, message: 'Code expired' });
    }

    await CashIntent.deleteOne({ mobile });
    await CashierCodeHistory.updateOne({ mobile, cashierCode }, { $set: { verified: true, verifiedAt: new Date() } });

    res.json({ success: true, message: 'Code verified' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.get('/cashier-code-history', async (req, res) => {
  try {
    const { skip, limit } = getPagination(req);
    const history = await CashierCodeHistory.find()
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(history);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching history' });
  }
});

/* ====================
   📌 START SERVER
==================== */
app.listen(PORT, () => console.log(`🚀 Server running at ${BASE_URL}`));
