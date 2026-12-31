-- 001: Load the messy flat sales spreadsheet into the staging schema.
-- Grain: one row per spreadsheet order line, with customer details and product details
-- repeated on every row, and a few rows packing several products/quantities/prices
-- into one comma-separated cell (the classic 1NF violation).
-- Every row carries org_id (the company from Better Auth in D1), including in the key.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  org_id text NOT NULL,
  line_id integer NOT NULL,
  order_ref text NOT NULL,
  order_date text NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  category_name text NOT NULL,
  product_names text NOT NULL,
  quantities text NOT NULL,
  unit_prices text NOT NULL,
  PRIMARY KEY (org_id, line_id)
);
