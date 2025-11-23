import pool from "./utils/db.js";

export const handler = async (event) => {
  const client = await pool.connect();

  try {
    const records = event.Records.map((r) => JSON.parse(r.body));

    console.log(`Received ${records.length} vendor records`);

    const query = `
      INSERT INTO vendors (
        vendor_name, vendor_code, email, phone, pan, gst, state, address, city, pincode
      ) VALUES 
      ${records.map(
        (_, i) =>
          `($${i * 10 + 1}, $${i * 10 + 2}, $${i * 10 + 3}, $${i * 10 + 4}, $${i * 10 + 5},
            $${i * 10 + 6}, $${i * 10 + 7}, $${i * 10 + 8}, $${i * 10 + 9}, $${i * 10 + 10})`
      ).join(", ")}
    `;

    const values = records.flatMap((item) => [
      item.vendorName || item["Vendor Name"],
      item.vendorCode || item["Vendor Code"],
      item.email || item["Email"],
      item.phone || item["Phone"],
      item.pan || item["PAN"],
      item.gst || item["GST"],
      item.state || item["State"],
      item.address || item["Address"],
      item.city || item["City"],
      item.pincode || item["Pincode"],
    ]);

    await client.query(query, values);
    console.log(`Inserted ${records.length} vendors successfully`);
  }
  catch (err) {
    console.error("Worker Lambda Error:", err);
    throw err;
  }
  finally {
    client.release();
  }
};