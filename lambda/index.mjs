import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { Client } from "pg";
import XLSX from "xlsx";

const s3 = new S3Client({ region: process.env.AWS_REGION || "eu-north-1" });

const dbConfig = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: { rejectUnauthorized: false },
};

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

async function getOrCreateVendor(client, vendorIdText, vendorName, vendorEmail) {
  const q = `SELECT id FROM vendors WHERE vendor_id_text = $1 OR (vendor_name = $2 AND vendor_email = $3) LIMIT 1`;
  const r = await client.query(q, [vendorIdText || null, vendorName || null, vendorEmail || null]);
  if (r.rowCount) return r.rows[0].id;

  const ins = await client.query(
    `INSERT INTO vendors (vendor_id_text, vendor_name, vendor_email, created_at, updated_at)
     VALUES ($1,$2,$3,NOW(),NOW()) RETURNING id`,
    [vendorIdText || null, vendorName || null, vendorEmail || null]
  );
  return ins.rows[0].id;
}

async function getOrCreateCategory(client, categoryName) {
  if (!categoryName) return null;
  const q = `SELECT id FROM categories WHERE category_name = $1 LIMIT 1`;
  const r = await client.query(q, [categoryName]);
  if (r.rowCount) return r.rows[0].id;

  const ins = await client.query(
    `INSERT INTO categories (category_name, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id`,
    [categoryName]
  );
  return ins.rows[0].id;
}

async function getOrCreateSubbrand(client, vendorId, subbrandName) {
  if (!subbrandName) return null;
  const q = `SELECT id FROM subbrands WHERE vendor_id = $1 AND subbrand_name = $2 LIMIT 1`;
  const r = await client.query(q, [vendorId, subbrandName]);
  if (r.rowCount) return r.rows[0].id;

  const ins = await client.query(
    `INSERT INTO subbrands (vendor_id, subbrand_name, created_at, updated_at) VALUES ($1, $2, NOW(), NOW()) RETURNING id`,
    [vendorId, subbrandName]
  );
  return ins.rows[0].id;
}

async function getOrCreateCar(client, make, model, yearStart, yearEnd, variant) {
  if (!make && !model) return null;
  // We don't have a cars table in your supplied schema; if you do, adapt this.
  // For now we'll store compatibility in product_compatibility directly, so return null.
  return null;
}

async function upsertProduct(client, product) {
  const q = `
    INSERT INTO products (
      vendor_id, category_id, subbrand_id,
      product_name, description, sku,
      mrp, price, stock, discount_percent, specs_json,
      created_at, updated_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW()
    )
    ON CONFLICT (sku) DO UPDATE SET
      vendor_id = EXCLUDED.vendor_id,
      category_id = EXCLUDED.category_id,
      subbrand_id = EXCLUDED.subbrand_id,
      product_name = EXCLUDED.product_name,
      description = EXCLUDED.description,
      mrp = EXCLUDED.mrp,
      price = EXCLUDED.price,
      stock = EXCLUDED.stock,
      discount_percent = EXCLUDED.discount_percent,
      specs_json = EXCLUDED.specs_json,
      updated_at = NOW()
    RETURNING id;
  `;
  const vals = [
    product.vendor_id,
    product.category_id,
    product.subbrand_id,
    product.product_name,
    product.description,
    product.sku,
    product.mrp,
    product.price,
    product.stock,
    product.discount_percent,
    product.specs_json
  ];
  const r = await client.query(q, vals);
  return r.rows[0].id;
}

async function insertProductImages(client, productId, imageUrls) {
  if (!imageUrls || imageUrls.length === 0) return;
  const q = `INSERT INTO product_images (product_id, image_url, created_at) VALUES ($1, $2, NOW())`;
  for (const url of imageUrls) {
    const trimmed = String(url || "").trim();
    if (!trimmed) continue;
    await client.query(q, [productId, trimmed]);
  }
}

async function insertProductCompatibility(client, productId, notes, carMake, carModel, carYearStart, carYearEnd, carVariant) {
  if (!productId) return;
  await client.query(
    `INSERT INTO product_compatibility
     (product_id, compatibility_notes, car_make, car_model, car_year_start, car_year_end, car_variant, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
    [productId, notes || null, carMake || null, carModel || null, carYearStart || null, carYearEnd || null, carVariant || null]
  );
}

export const handler = async (event) => {
  console.log("Lambda handler start");
  console.log("Event sample:", JSON.stringify(event?.Records?.[0] || {}, null, 2));

  let client;
  try {
    const rec = event.Records && event.Records[0];
    if (!rec || !rec.s3) {
      throw new Error("Event does not contain S3 record");
    }

    const bucket = rec.s3.bucket.name;
    const key = decodeURIComponent(rec.s3.object.key.replace(/\+/g, " "));
    console.log("S3 bucket/key:", bucket, key);

    const getCmd = new GetObjectCommand({ Bucket: bucket, Key: key });
    const resp = await s3.send(getCmd);
    const buffer = await streamToBuffer(resp.Body);
    console.log("Downloaded bytes:", buffer.length);

    const workbook = XLSX.read(buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });
    console.log("Parsed rows count:", rows.length);
    if (!rows.length) return { statusCode: 200, body: JSON.stringify({ message: "No rows found" }) };

    client = new Client(dbConfig);
    await client.connect();
    console.log("Connected to Postgres");

    let processed = 0;
    for (const raw of rows) {
      const r = {};
      for (const k of Object.keys(raw)) {
        r[k.toString().trim().toLowerCase()] = raw[k];
      }

      const vendor_id_text = r["vendor_id"] ?? r["vendor_id_text"] ?? r["vendor id"] ?? null;
      const vendor_name = r["vendor_name"] ?? r["vendor name"] ?? r["vendor"] ?? null;
      const vendor_email = r["vendor_email"] ?? r["vendor email"] ?? null;

      const category_name = r["category_name"] ?? r["category name"] ?? r["category"] ?? null;
      const subbrand_name = r["subbrand_name"] ?? r["subbrand name"] ?? null;

      const product_name = r["product_name"] ?? r["product name"] ?? r["product"] ?? null;
      const sku = (r["sku"] ?? r["s k u"] ?? "").toString().trim();
      const description = r["description"] ?? null;

      const mrp = r["mrp"] != null ? Number(r["mrp"]) : null;
      const price = r["price"] != null ? Number(r["price"]) : null;
      const stock = r["stock"] != null ? parseInt(r["stock"], 10) : 0;
      const discount_percent = (r["discount (%)"] ?? r["discount"] ?? null) != null ? Number(r["discount (%)"] ?? r["discount"]) : null;

      const image_url_cell = r["image_url"] ?? r["image url"] ?? r["image"] ?? null;
      const imageUrls = image_url_cell ? String(image_url_cell).split(",").map(s => s.trim()).filter(Boolean) : [];

      const compatibility_notes = r["compatibility_notes"] ?? r["compatibility notes"] ?? null;
      const car_make = r["car_make"] ?? r["car make"] ?? null;
      const car_model = r["car_model"] ?? r["car model"] ?? null;
      const car_year_start = r["car_year_start"] ? parseInt(r["car_year_start"], 10) : null;
      const car_year_end = r["car_year_end"] ? parseInt(r["car_year_end"], 10) : null;
      const car_variant = r["car_variant"] ?? null;

      const specs_json_raw = r["specs_json"] ?? r["specs json"] ?? r["specs"] ?? null;
      let specs_json = null;
      if (specs_json_raw) {
        try {
          specs_json = typeof specs_json_raw === "object" ? specs_json_raw : JSON.parse(String(specs_json_raw));
        }
        catch (e) {
          specs_json = { raw: String(specs_json_raw) };
        }
      }

      if (!sku || !product_name) {
        console.warn("Skipping row: missing SKU or product_name", { sku, product_name });
        continue;
      }

      await client.query("BEGIN");
      try {
        const vendor_id = await getOrCreateVendor(client, vendor_id_text, vendor_name, vendor_email);
        const category_id = await getOrCreateCategory(client, category_name);
        const subbrand_id = await getOrCreateSubbrand(client, vendor_id, subbrand_name);

        const productPayload = {
          vendor_id,
          category_id,
          subbrand_id,
          product_name,
          description,
          sku,
          mrp,
          price,
          stock,
          discount_percent,
          specs_json
        };

        const productId = await upsertProduct(client, productPayload);

        if (imageUrls.length) {
          await insertProductImages(client, productId, imageUrls);
        }

        if (compatibility_notes || car_make || car_model || car_year_start || car_year_end || car_variant) {
          await insertProductCompatibility(client, productId, compatibility_notes, car_make, car_model, car_year_start, car_year_end, car_variant);
        }

        await client.query("COMMIT");
        processed++;
        console.log(`Row committed. SKU=${sku}, productId=${productId}`);
      }
      catch (rowErr) {
        await client.query("ROLLBACK");
        console.error("Row processing failed, rolled back:", rowErr);
      }
    } 

    await client.end();
    console.log("Processing finished. rowsProcessed:", processed);
    return { statusCode: 200, body: JSON.stringify({ processed }) };
  }
  catch (err) {
    console.error("Fatal handler error:", err);
    if (client) {
      try { await client.end(); } catch (e) { /* ignore */ }
    }
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};