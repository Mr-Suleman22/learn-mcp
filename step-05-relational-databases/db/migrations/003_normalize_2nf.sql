-- 003: Second Normal Form (2NF) — every non-key column depends on the WHOLE composite key.
-- Rule broken in staging.sales_1nf (key = org_id, order_id, line_no):
--   order_date, customer_name, customer_email and customer_city depend only on
--   (org_id, order_id) — part of the key — so they repeat on every line of the order.
-- Fix: separate order-level facts (orders_2nf) from order-line facts (order_lines_2nf),
-- linked by a foreign key that also includes org_id.
-- Still NOT fixed here (that is 3NF): on orders_2nf, customer_name and customer_city depend
-- on the customer (customer_email), not on the order; on order_lines_2nf, category_name
-- depends on product_name (a non-key column), not on this order line.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_email text NOT NULL,
  customer_name text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.order_lines_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id)
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, customer_email, customer_name, customer_city
)
SELECT
  org_id, order_id, order_date, customer_email, customer_name, customer_city
FROM (
  SELECT
    s.org_id,
    s.order_id,
    s.order_date,
    s.customer_email,
    s.customer_name,
    s.customer_city,
    row_number() OVER (PARTITION BY s.org_id, s.order_id ORDER BY s.line_no) AS rn
  FROM staging.sales_1nf s
) first_line_per_order
WHERE rn = 1
ON CONFLICT DO NOTHING;

INSERT INTO staging.order_lines_2nf (
  org_id, order_id, line_no, product_name, category_name, quantity, unit_price
)
SELECT
  org_id, order_id, line_no, product_name, category_name, quantity, unit_price
FROM staging.sales_1nf
ON CONFLICT DO NOTHING;
