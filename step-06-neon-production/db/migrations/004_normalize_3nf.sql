-- 004: Third Normal Form (3NF) — no non-key column depends on another non-key column.
-- Rules broken after 2NF:
--   - customer_name and customer_city depend on the customer, not on the order
--     (two orders for the same customer can disagree);
--   - category_name and catalog price depend on the product, not on the order line.
-- Result: five tables in public — customers, categories, products, orders, order_items —
-- each with org_id in EVERY primary key, UNIQUE constraint and foreign key, NOT NULL on
-- required fields, and CHECK rules enforced by Postgres for every writer.
-- Deliberate 3NF exception ("copy on purpose"): order_items.unit_price keeps the price
-- charged at the time of that sale, so changing products.price later never rewrites
-- historical revenue. line_total is not stored because quantity * unit_price derives it.

CREATE TABLE IF NOT EXISTS public.categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  name text NOT NULL,
  category_id text NOT NULL,
  price numeric(12,2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_id text NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS orders_org_date_idx
  ON public.orders (org_id, order_date);
CREATE INDEX IF NOT EXISTS orders_org_customer_idx
  ON public.orders (org_id, customer_id);
CREATE INDEX IF NOT EXISTS order_items_org_product_idx
  ON public.order_items (org_id, product_id);

INSERT INTO public.categories (org_id, category_id, name)
SELECT
  org_id,
  trim(both '-' from left(lower(regexp_replace(category_name, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS category_id,
  category_name AS name
FROM (
  SELECT DISTINCT org_id, category_name FROM staging.sales_1nf
) distinct_categories
ON CONFLICT DO NOTHING;

INSERT INTO public.products (org_id, product_id, name, category_id, price)
SELECT
  s.org_id,
  trim(both '-' from left(lower(regexp_replace(s.product_name, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS product_id,
  s.product_name AS name,
  trim(both '-' from left(lower(regexp_replace(s.category_name, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS category_id,
  MAX(s.unit_price) AS price
FROM staging.sales_1nf s
GROUP BY s.org_id, s.product_name, s.category_name
ON CONFLICT DO NOTHING;

INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT
  grouped.org_id,
  trim(both '-' from left(lower(regexp_replace(grouped.email, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS customer_id,
  grouped.name,
  grouped.email,
  grouped.city
FROM (
  SELECT
    s.org_id,
    lower(trim(s.customer_email)) AS email,
    mode() WITHIN GROUP (ORDER BY s.customer_name) AS name,
    mode() WITHIN GROUP (ORDER BY s.customer_city) AS city
  FROM staging.sales_1nf s
  GROUP BY s.org_id, lower(trim(s.customer_email))
) grouped
ON CONFLICT DO NOTHING;

INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
SELECT
  o.org_id,
  o.order_id,
  o.order_date,
  trim(both '-' from left(lower(regexp_replace(o.customer_email, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS customer_id
FROM staging.orders_2nf o
ON CONFLICT DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  l.org_id,
  l.order_id,
  l.line_no,
  trim(both '-' from left(lower(regexp_replace(l.product_name, '[^a-zA-Z0-9]+', '-', 'g')), 60)) AS product_id,
  l.quantity,
  l.unit_price
FROM staging.order_lines_2nf l
ON CONFLICT DO NOTHING;
