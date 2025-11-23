import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { Client } from "pg";
import * as XLSX from "xlsx";

const s3 = new S3Client({ region: process.env.AWS_REGION || "eu-north-1" });

const dbConfig = {
  host: process.env.DB_HOST,
  port: 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: { rejectUnauthorized: false }
};

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

// Helper: Get or create vendor
async function getOrCreateVendor(client, vendorId, vendorName, vendorEmail) {
  // Check if vendor exists - FIXED: Use business_name instead of vendor_name
  const vendorCheck = await client.query(
    `SELECT id FROM vendors WHERE business_name = $1`,
    [vendorName]
  );

  if (vendorCheck.rows.length > 0) {
    return vendorCheck.rows[0].id;
  }

  // Create new vendor
  const vendorInsert = await client.query(
    `INSERT INTO vendors (business_name, support_email, approval_status)
     VALUES ($1, $2, 'approved')
     RETURNING id`,
    [vendorName, vendorEmail]
  );

  return vendorInsert.rows[0].id;
}

// Helper: Get or create category
async function getOrCreateCategory(client, categoryName) {
  const slug = categoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  
  const categoryCheck = await client.query(
    `SELECT id FROM categories WHERE slug = $1`,
    [slug]
  );

  if (categoryCheck.rows.length > 0) {
    return categoryCheck.rows[0].id;
  }

  const categoryInsert = await client.query(
    `INSERT INTO categories (name, slug, is_active, level)
     VALUES ($1, $2, true, 0)
     RETURNING id`,
    [categoryName, slug]
  );

  return categoryInsert.rows[0].id;
}

// Helper: Get or create subbrand
async function getOrCreateSubbrand(client, vendorId, subbrandName) {
  if (!subbrandName) return null;

  const slug = subbrandName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  
  const subbrandCheck = await client.query(
    `SELECT id FROM subbrands WHERE vendor_id = $1 AND slug = $2`,
    [vendorId, slug]
  );

  if (subbrandCheck.rows.length > 0) {
    return subbrandCheck.rows[0].id;
  }

  const subbrandInsert = await client.query(
    `INSERT INTO subbrands (vendor_id, name, slug, is_active)
     VALUES ($1, $2, $3, true)
     RETURNING id`,
    [vendorId, subbrandName, slug]
  );

  return subbrandInsert.rows[0].id;
}

// Helper: Get or create car
async function getOrCreateCar(client, make, model, yearStart, yearEnd, variant) {
  if (!make || !model) return null;

  const carCheck = await client.query(
    `SELECT id FROM cars WHERE make = $1 AND model = $2 AND year = $3 AND variant = $4`,
    [make, model, yearStart, variant]
  );

  if (carCheck.rows.length > 0) {
    return carCheck.rows[0].id;
  }

  const carInsert = await client.query(
    `INSERT INTO cars (make, model, year, variant, is_active)
     VALUES ($1, $2, $3, $4, true)
     RETURNING id`,
    [make, model, yearStart, variant]
  );

  return carInsert.rows[0].id;
}

export const handler = async (event) => {
  console.log("S3 Event Received:", JSON.stringify(event, null, 2));

  try {
    const record = event.Records[0];
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));

    console.log(`Fetching file from S3: ${bucket}/${key}`);

    const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const buffer = await streamToBuffer(Body);

    const workbook = XLSX.read(buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet);
    console.log(`Parsed ${rows.length} rows from Excel`);

    const client = new Client(dbConfig);
    await client.connect();
    console.log("Connected to database");

    let successCount = 0;
    let errorCount = 0;

    for (const row of rows) {
      try {
        await client.query('BEGIN');

        // Extract data from Excel columns
        const vendorId = row['vendor_id'];
        const vendorName = row['vendor_name'];
        const vendorEmail = row['vendor_email'];
        const categoryName = row['category_name'];
        const productName = row['product_name'];
        const subbrandName = row['subbrand_name'];
        const description = row['description'];
        const sku = row['sku'];
        const mrp = row['mrp'];
        const price = row['price'];
        const stock = row['stock'];
        const discountPercent = row['discount (%)'];
        const imageUrl = row['image_url'];
        const compatibilityNotes = row['compatibility_notes'];
        const carMake = row['car_make'];
        const carModel = row['car_model'];
        const carYearStart = row['car_year_start'];
        const carYearEnd = row['car_year_end'];
        const carVariant = row['car_variant'];
        const specsJson = row['specs_json'];

        if (!productName || !sku) {
          console.log(`Skipping row - missing product_name or sku`);
          await client.query('ROLLBACK');
          continue;
        }

        // Get or create vendor
        const dbVendorId = await getOrCreateVendor(client, vendorId, vendorName, vendorEmail);

        // Get or create category
        const categoryId = await getOrCreateCategory(client, categoryName);

        // Get or create subbrand
        const subbrandId = await getOrCreateSubbrand(client, dbVendorId, subbrandName);

        // Generate slug from product name
        const productSlug = `${sku}-${productName}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');

        // Check if product already exists
        const productCheck = await client.query(
          `SELECT id FROM products WHERE sku = $1`,
          [sku]
        );

        let productId;

        if (productCheck.rows.length > 0) {
          // Update existing product
          productId = productCheck.rows[0].id;
          await client.query(
            `UPDATE products 
             SET title = $1, description = $2, price = $3, compare_at_price = $4,
                 discount_percentage = $5, stock = $6, primary_image = $7,
                 category_id = $8, vendor_id = $9, subbrand_id = $10,
                 brand_name = $11, status = 'active', updated_at = NOW()
             WHERE id = $12`,
            [
              productName, description, price, mrp, discountPercent, stock,
              imageUrl, categoryId, dbVendorId, subbrandId, subbrandName, productId
            ]
          );
        } else {
          // Insert new product
          const productInsert = await client.query(
            `INSERT INTO products (
              vendor_id, subbrand_id, category_id, title, slug, description,
              sku, price, compare_at_price, discount_percentage, stock,
              brand_name, primary_image, status, is_universal
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'active', false)
            RETURNING id`,
            [
              dbVendorId, subbrandId, categoryId, productName, productSlug,
              description, sku, price, mrp, discountPercent, stock,
              subbrandName, imageUrl
            ]
          );
          productId = productInsert.rows[0].id;
        }

        // Handle car compatibility
        if (carMake && carModel && carYearStart) {
          const carId = await getOrCreateCar(client, carMake, carModel, carYearStart, carYearEnd, carVariant);
          
          if (carId) {
            await client.query(
              `INSERT INTO product_cars (product_id, car_id, notes)
               VALUES ($1, $2, $3)
               ON CONFLICT (product_id, car_id) DO NOTHING`,
              [productId, carId, compatibilityNotes]
            );
          }
        }

        await client.query('COMMIT');
        successCount++;
        
        if (successCount % 50 === 0) {
          console.log(`Processed ${successCount} products...`);
        }

      } catch (err) {
        await client.query('ROLLBACK');
        console.error("Row processing failed, rolled back:", err);
        errorCount++;
      }
    }

    await client.end();
    
    console.log(`Import complete! Success: ${successCount}, Errors: ${errorCount}`);

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: "Data imported successfully!",
        success: successCount,
        errors: errorCount
      })
    };
  }
  catch (err) {
    console.error("Lambda Error:", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: err.message })
    };
  }
};