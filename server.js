import express from "express";
import multer from "multer";
import AWS from "aws-sdk";
import dotenv from "dotenv";
import fs from "fs";
import pkg from "pg";
const { Pool } = pkg;

dotenv.config();

const s3 = new AWS.S3({
    region: process.env.AWS_REGION.trim(),
    accessKeyId: process.env.AWS_ACCESS_KEY_ID.trim(),
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY.trim(),
    signatureVersion: "v4",
});

const app = express();
app.use(express.json())

const pool = new Pool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: 5432,
    ssl: { rejectUnauthorized: false },
});

const upload = multer({ dest: "uploads/" });

app.post("/upload", upload.single("file"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "No file uploaded" });
        }

        const file = req.file;
        const fileStream = fs.createReadStream(file.path);

        const params = {
            Bucket: process.env.S3_BUCKET.trim(),
            Key: `uploads/${Date.now()}-${file.originalname}`,
            Body: fileStream,
            ContentType: file.mimetype,
        };

        const result = await s3.upload(params).promise();

        fs.unlinkSync(file.path);

        return res.json({
            message: "File uploaded to S3 successfully!",
            location: result.Location,
            key: result.Key,
        });
    }
    catch (err) {
        console.error("Upload error:", err);
        return res.status(500).json({
            error: "Upload failed",
            details: err.message,
        });
    }
});

app.get("/vendors", async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM vendors;");
        res.json(result.rows);
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.get("/products", async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM products;");
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/compatibility', async (req, res) => {
    try {
        const result = await pool.query(`
      SELECT 
        pc.id,
        pc.product_id,
        pc.car_id,
        pc.notes,
        p.title as product_title,
        p.sku,
        c.make,
        c.model,
        c.year,
        c.variant
      FROM product_cars pc
      JOIN products p ON pc.product_id = p.id
      JOIN cars c ON pc.car_id = c.id
      ORDER BY pc.created_at DESC
    `);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/images', async (req, res) => {
    try {
        const result = await pool.query(`
      SELECT 
        id as product_id,
        title,
        sku,
        primary_image,
        CASE 
          WHEN primary_image IS NOT NULL THEN 1 
          ELSE 0 
        END as image_count
      FROM products
      WHERE primary_image IS NOT NULL
      ORDER BY created_at DESC
    `);
        res.json(result.rows);
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/products/full', async (req, res) => {
    try {
        const result = await pool.query(`
      SELECT 
        p.*,
        v.business_name as vendor_name,
        c.name as category_name,
        sb.name as subbrand_name
      FROM products p
      LEFT JOIN vendors v ON p.vendor_id = v.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN subbrands sb ON p.subbrand_id = sb.id
      WHERE p.deleted_at IS NULL
      ORDER BY p.created_at DESC
    `);
        res.json(result.rows);
    }
    catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.listen(8080, () => console.log("Server running on port 8080"));