import AWS from "aws-sdk";
import xlsx from "xlsx";
import dotenv from "dotenv";
import pool from "../utils/db.js";

dotenv.config();

const s3 = new AWS.S3({ region: process.env.AWS_REGION });

export const handler = async (event) => {
  try {
    const record = event.Records[0];
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));

    console.log(`Processing Excel file: ${bucket}/${key}`);

    const s3Object = await s3.getObject({ Bucket: bucket, Key: key }).promise();

    const workbook = xlsx.read(s3Object.Body, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const jsonData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
    console.log(`Parsed ${jsonData.length} rows`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS vendors (
        id SERIAL PRIMARY KEY,
        vendor_name VARCHAR(255),
        contact_name VARCHAR(255),
        contact_email VARCHAR(255),
        phone_number VARCHAR(50),
        address TEXT,
        city VARCHAR(100),
        state VARCHAR(100),
        pincode VARCHAR(20),
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    for (const row of jsonData) {
      const {
        vendor_name,
        contact_name,
        contact_email,
        phone_number,
        address,
        city,
        state,
        pincode,
      } = row;

      await pool.query(
        `INSERT INTO vendors 
          (vendor_name, contact_name, contact_email, phone_number, address, city, state, pincode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          vendor_name,
          contact_name,
          contact_email,
          phone_number,
          address,
          city,
          state,
          pincode,
        ]
      );
    }

    console.log("Successfully inserted all vendor rows!");
    return { statusCode: 200, body: JSON.stringify({ message: "Data inserted!" }) };
  }
  catch (err) {
    console.error("Lambda Error:", err);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};