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
  ssl: { rejectUnauthorized: false },
  // Performance tuning
  max: 1, // Single connection for Lambda
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
};

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

// ===== ULTRA-OPTIMIZED BATCH PROCESSORS WITH UNNEST =====

async function bulkUpsertWithUnnest(client, rows) {
  // Pre-process all data in one pass
  const vendors = new Map();
  const categories = new Map();
  const subbrands = new Map();
  const cars = new Map();
  const products = [];

  rows.forEach(row => {
    const vendorName = row['vendor_name'];
    const categoryName = row['category_name'];
    const subbrandName = row['subbrand_name'];
    const productName = row['product_name'];
    const sku = row['sku'];

    if (vendorName) {
      vendors.set(vendorName, row['vendor_email'] || '');
    }

    if (categoryName) {
      const slug = categoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      categories.set(slug, categoryName);
    }

    if (vendorName && subbrandName) {
      const key = `${vendorName}:${subbrandName}`;
      const slug = subbrandName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      subbrands.set(key, { vendorName, name: subbrandName, slug });
    }

    if (row['car_make'] && row['car_model'] && row['car_year_start']) {
      const key = `${row['car_make']}:${row['car_model']}:${row['car_year_start']}:${row['car_variant'] || ''}`;
      cars.set(key, {
        make: row['car_make'],
        model: row['car_model'],
        year: row['car_year_start'],
        variant: row['car_variant'] || ''
      });
    }

    if (productName && sku && vendorName && categoryName) {
      products.push(row);
    }
  });

  return { vendors, categories, subbrands, cars, products };
}

async function processAllData(client, preprocessed) {
  const maps = { vendor: new Map(), category: new Map(), subbrand: new Map(), car: new Map() };

  // 1. VENDORS
  if (preprocessed.vendors.size > 0) {
    const vendorNames = Array.from(preprocessed.vendors.keys());
    const vendorEmails = Array.from(preprocessed.vendors.values());

    const existingVendors = await client.query(
      `SELECT id, business_name FROM vendors WHERE business_name = ANY($1::text[])`,
      [vendorNames]
    );
    existingVendors.rows.forEach(r => maps.vendor.set(r.business_name, r.id));

    const newVendorNames = [];
    const newVendorEmails = [];
    vendorNames.forEach((name, idx) => {
      if (!maps.vendor.has(name)) {
        newVendorNames.push(name);
        newVendorEmails.push(vendorEmails[idx]);
      }
    });

    if (newVendorNames.length > 0) {
      const vendorResult = await client.query(`
        WITH input_data AS (
          SELECT unnest($1::text[]) as business_name, unnest($2::text[]) as support_email
        )
        INSERT INTO vendors (business_name, support_email, approval_status)
        SELECT business_name, support_email, 'approved' FROM input_data
        RETURNING id, business_name
      `, [newVendorNames, newVendorEmails]);
      vendorResult.rows.forEach(r => maps.vendor.set(r.business_name, r.id));
    }
    
    console.log(`✅ ${maps.vendor.size} vendors processed`);
  }

  // 2. CATEGORIES
  if (preprocessed.categories.size > 0) {
    const categorySlugs = Array.from(preprocessed.categories.keys());
    const categoryNames = Array.from(preprocessed.categories.values());

    await client.query(`
      WITH input_data AS (SELECT unnest($1::text[]) as name, unnest($2::text[]) as slug)
      INSERT INTO categories (name, slug, is_active, level)
      SELECT name, slug, true, 0 FROM input_data
      ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
    `, [categoryNames, categorySlugs]);

    const allCategories = await client.query(
      `SELECT id, slug FROM categories WHERE slug = ANY($1::text[])`,
      [categorySlugs]
    );
    allCategories.rows.forEach(r => maps.category.set(r.slug, r.id));
    
    console.log(`✅ ${maps.category.size} categories processed`);
  }

  // 3. SUBBRANDS
  if (preprocessed.subbrands.size > 0) {
    const subbrandData = Array.from(preprocessed.subbrands.values());
    const vendorIds = subbrandData.map(s => maps.vendor.get(s.vendorName)).filter(Boolean);
    const subbrandNames = subbrandData.map(s => s.name);
    const subbrandSlugs = subbrandData.map(s => s.slug);

    if (vendorIds.length > 0) {
      await client.query(`
        WITH input_data AS (
          SELECT unnest($1::uuid[]) as vendor_id, unnest($2::text[]) as name, unnest($3::text[]) as slug
        )
        INSERT INTO subbrands (vendor_id, name, slug, is_active)
        SELECT vendor_id, name, slug, true FROM input_data
        ON CONFLICT (vendor_id, slug) DO UPDATE SET name = EXCLUDED.name
      `, [vendorIds, subbrandNames, subbrandSlugs]);

      const allSubbrands = await client.query(
        `SELECT id, vendor_id, slug FROM subbrands WHERE vendor_id = ANY($1::uuid[])`,
        [vendorIds]
      );
      allSubbrands.rows.forEach(r => {
        maps.subbrand.set(`${r.vendor_id}:${r.slug}`, r.id);
      });
         
      console.log(`✅ ${maps.subbrand.size} subbrands processed`);
    }
  }

  // 4. CARS - WITH VALIDATION
  if (preprocessed.cars.size > 0) {
    const carData = Array.from(preprocessed.cars.values());
    
    // Double-check validation - filter out any invalid years
    const validCars = carData.filter(c => {
      const year = parseInt(c.year, 10);
      const isValid = !isNaN(year) && year >= 1900 && year <= 2100;
      if (!isValid) {
        console.warn(`⚠️ Skipping invalid car: ${c.make} ${c.model} year=${c.year}`);
      }
      return isValid;
    });

    if (validCars.length > 0) {
      const makes = validCars.map(c => c.make);
      const models = validCars.map(c => c.model);
      const years = validCars.map(c => parseInt(c.year, 10)); // Ensure all are integers
      const variants = validCars.map(c => c.variant);

      await client.query(`
        WITH input_data AS (
          SELECT unnest($1::text[]) as make, unnest($2::text[]) as model, 
                 unnest($3::integer[]) as year, unnest($4::text[]) as variant
        )
        INSERT INTO cars (make, model, year, variant, is_active)
        SELECT make, model, year, variant, true FROM input_data
        ON CONFLICT (make, model, year, variant) DO UPDATE SET is_active = true
      `, [makes, models, years, variants]);

      const allCars = await client.query(`SELECT id, make, model, year, variant FROM cars`);
      allCars.rows.forEach(r => {
        const key = `${r.make}:${r.model}:${r.year}:${r.variant}`;
        maps.car.set(key, r.id);
      });

      console.log(`✅ ${validCars.length} cars processed${carData.length !== validCars.length ? ` (${carData.length - validCars.length} invalid skipped)` : ''}`);
    } else {
      console.log(`⚠️ No valid cars found in ${carData.length} rows`);
    }
  }

  return maps;
}


async function bulkInsertProducts(client, products, maps) {
  if (products.length === 0) return 0;

  // Prepare all product data
  const vendorIds = [];
  const subbrandIds = [];
  const categoryIds = [];
  const titles = [];
  const slugs = [];
  const descriptions = [];
  const skus = [];
  const prices = [];
  const compareAtPrices = [];
  const discountPercentages = [];
  const stocks = [];
  const brandNames = [];
  const primaryImages = [];

  products.forEach(row => {
    const vendorName = row['vendor_name'];
    const categoryName = row['category_name'];
    const subbrandName = row['subbrand_name'];
    const productName = row['product_name'];
    const sku = row['sku'];

    const vendorId = maps.vendor.get(vendorName);
    const categorySlug = categoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const categoryId = maps.category.get(categorySlug);

    if (!vendorId || !categoryId) return;

    let subbrandId = null;
    if (subbrandName && vendorId) {
      const subbrandSlug = subbrandName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      subbrandId = maps.subbrand.get(`${vendorId}:${subbrandSlug}`);
    }

    const productSlug = `${sku}-${productName}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    vendorIds.push(vendorId);
    subbrandIds.push(subbrandId);
    categoryIds.push(categoryId);
    titles.push(productName);
    slugs.push(productSlug);
    descriptions.push(row['description'] || '');
    skus.push(sku);
    prices.push(parseFloat(row['price']) || 0);
    compareAtPrices.push(parseFloat(row['mrp']) || 0);
    discountPercentages.push(parseFloat(row['discount (%)']) || 0);
    stocks.push(parseInt(row['stock']) || 0);
    brandNames.push(subbrandName || '');
    primaryImages.push(row['image_url'] || '');
  });

  // Single UNNEST query for all products
  await client.query(`
    WITH input_data AS (
      SELECT 
        unnest($1::uuid[]) as vendor_id,
        unnest($2::uuid[]) as subbrand_id,
        unnest($3::uuid[]) as category_id,
        unnest($4::text[]) as title,
        unnest($5::text[]) as slug,
        unnest($6::text[]) as description,
        unnest($7::text[]) as sku,
        unnest($8::numeric[]) as price,
        unnest($9::numeric[]) as compare_at_price,
        unnest($10::numeric[]) as discount_percentage,
        unnest($11::integer[]) as stock,
        unnest($12::text[]) as brand_name,
        unnest($13::text[]) as primary_image
    )
    INSERT INTO products (
      vendor_id, subbrand_id, category_id, title, slug, description,
      sku, price, compare_at_price, discount_percentage, stock,
      brand_name, primary_image, status, is_universal
    )
    SELECT 
      vendor_id, subbrand_id, category_id, title, slug, description,
      sku, price, compare_at_price, discount_percentage, stock,
      brand_name, primary_image, 'active', false
    FROM input_data
    ON CONFLICT (sku) DO UPDATE SET
      title = EXCLUDED.title,
      description = EXCLUDED.description,
      price = EXCLUDED.price,
      compare_at_price = EXCLUDED.compare_at_price,
      discount_percentage = EXCLUDED.discount_percentage,
      stock = EXCLUDED.stock,
      primary_image = EXCLUDED.primary_image,
      category_id = EXCLUDED.category_id,
      vendor_id = EXCLUDED.vendor_id,
      subbrand_id = EXCLUDED.subbrand_id,
      brand_name = EXCLUDED.brand_name,
      status = 'active',
      updated_at = NOW()
  `, [
    vendorIds, subbrandIds, categoryIds, titles, slugs, descriptions,
    skus, prices, compareAtPrices, discountPercentages, stocks,
    brandNames, primaryImages
  ]);

  return vendorIds.length;
}

async function bulkInsertProductCars(client, products, maps) {
  // Get all product IDs
  const skus = products.map(p => p['sku']).filter(Boolean);
  if (skus.length === 0) return;

  const productResult = await client.query(
    `SELECT id, sku FROM products WHERE sku = ANY($1::text[])`,
    [skus]
  );
  
  const productMap = new Map();
  productResult.rows.forEach(r => productMap.set(r.sku, r.id));

  // Build relationships
  const productIds = [];
  const carIds = [];
  const notes = [];

  products.forEach(row => {
    const sku = row['sku'];
    const carKey = `${row['car_make']}:${row['car_model']}:${row['car_year_start']}:${row['car_variant'] || ''}`;
    
    const productId = productMap.get(sku);
    const carId = maps.car.get(carKey);

    if (productId && carId) {
      productIds.push(productId);
      carIds.push(carId);
      notes.push(row['compatibility_notes'] || '');
    }
  });

  if (productIds.length === 0) return;

  // Single UNNEST query for all relationships
  await client.query(`
    WITH input_data AS (
      SELECT 
        unnest($1::uuid[]) as product_id,
        unnest($2::uuid[]) as car_id,
        unnest($3::text[]) as notes
    )
    INSERT INTO product_cars (product_id, car_id, notes)
    SELECT product_id, car_id, notes
    FROM input_data
    ON CONFLICT (product_id, car_id) DO NOTHING
  `, [productIds, carIds, notes]);

  console.log(`✅ Linked ${productIds.length} product-car relationships`);
}

// ===== MAIN HANDLER =====

export const handler = async (event) => {
  console.log("📥 S3 Event Received");
  const startTime = Date.now();

  try {
    const record = event.Records[0];
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));

    console.log(`📦 Fetching: ${bucket}/${key}`);

    const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const buffer = await streamToBuffer(Body);

    const workbook = XLSX.read(buffer, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet);
    
    const parseTime = Date.now() - startTime;
    console.log(`✅ Parsed ${rows.length} rows in ${parseTime}ms`);

    // Preprocess in memory (fast)
    const preprocessStart = Date.now();
    const preprocessed = await bulkUpsertWithUnnest(null, rows);
    console.log(`✅ Preprocessed in ${Date.now() - preprocessStart}ms`);

    // Connect to database
    const client = new Client(dbConfig);
    await client.connect();
    console.log("✅ Connected to database");

    await client.query('BEGIN');

    try {
      // Process all master data (vendors, categories, subbrands, cars)
      const dbStart = Date.now();
      const maps = await processAllData(client, preprocessed);
      console.log(`✅ Master data processed in ${Date.now() - dbStart}ms`);

      // Insert all products
      const prodStart = Date.now();
      const productCount = await bulkInsertProducts(client, preprocessed.products, maps);
      console.log(`✅ ${productCount} products inserted in ${Date.now() - prodStart}ms`);

      // Link product-car relationships
      const linkStart = Date.now();
      await bulkInsertProductCars(client, preprocessed.products, maps);
      console.log(`✅ Relationships linked in ${Date.now() - linkStart}ms`);

      await client.query('COMMIT');

      const totalDuration = ((Date.now() - startTime) / 1000).toFixed(2);
      const rowsPerSec = (rows.length / parseFloat(totalDuration)).toFixed(0);

      console.log(`🎉 COMPLETE in ${totalDuration}s! ${rowsPerSec} rows/sec`);

      await client.end();

      return {
        statusCode: 200,
        body: JSON.stringify({
          message: "Data imported successfully!",
          total_rows: rows.length,
          success: productCount,
          duration_seconds: parseFloat(totalDuration),
          rows_per_second: parseInt(rowsPerSec),
          stats: {
            vendors: preprocessed.vendors.size,
            categories: preprocessed.categories.size,
            subbrands: preprocessed.subbrands.size,
            cars: preprocessed.cars.size,
            products: productCount
          }
        })
      };

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

  } catch (err) {
    console.error("❌ Lambda Error:", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ 
        error: err.message,
        stack: err.stack 
      })
    };
  }
};
