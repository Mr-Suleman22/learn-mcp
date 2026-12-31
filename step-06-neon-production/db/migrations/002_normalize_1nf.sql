-- 002: First Normal Form (1NF) — one atomic value per cell, no repeating groups.
-- Rule broken in staging.flat_sales: product_names, quantities and unit_prices hold
-- comma-separated lists on multi-product rows (for example "A4 Notebook, Spiral Notebook").
-- Fix: split all three cells by position so each product/quantity/price triple becomes
-- its own atomic row, with a contiguous line number per order and org_id in the key.
-- Still NOT fixed here (that is 2NF and 3NF): customer name/email/city and product/category/price
-- repeat on many rows, and two orders of the same customer can show different cities or names.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

INSERT INTO staging.sales_1nf (
  org_id, order_id, line_no, order_date,
  customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
WITH split_cells AS (
  SELECT
    f.org_id,
    f.order_ref AS order_id,
    f.line_id,
    f.order_date,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    trim(p.product_name) AS product_name,
    f.category_name,
    trim(q.qty_text)::integer AS quantity,
    trim(pr.price_text)::numeric(12,2) AS unit_price,
    p.ord AS item_ord
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ',')) WITH ORDINALITY AS p(product_name, ord)
  CROSS JOIN LATERAL unnest(string_to_array(f.quantities, ',')) WITH ORDINALITY AS q(qty_text, q_ord)
  CROSS JOIN LATERAL unnest(string_to_array(f.unit_prices, ',')) WITH ORDINALITY AS pr(price_text, p_ord)
  WHERE q.q_ord = p.ord AND pr.p_ord = p.ord
)
SELECT
  org_id,
  order_id,
  row_number() OVER (PARTITION BY org_id, order_id ORDER BY line_id, item_ord)::integer AS line_no,
  order_date::date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category_name,
  quantity,
  unit_price
FROM split_cells
ON CONFLICT DO NOTHING;
