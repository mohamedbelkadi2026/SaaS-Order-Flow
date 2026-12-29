-- Livcash parcels dispatched before bulk shipping persisted the city fee.
UPDATE orders
SET shipping_cost = CASE
  WHEN city_key = 'casablanca' THEN 2000
  WHEN city_key IN ('temara', 'sale', 'mohammedia', 'mohammadia', 'rabat', 'sale el jadida', 'kenitra') THEN 2500
  WHEN city_key IN ('dar bouazza', 'ain aouda', 'ain attig', 'skhirat', 'bouznika', 'benslimane', 'el aarjat', 'el aarjate', 'tamesna') THEN 3000
  ELSE 3500
END
FROM (
  SELECT id, trim(regexp_replace(
    regexp_replace(normalize(lower(coalesce(customer_city, '')), NFD), '[̀-ͯ]', '', 'g'),
    '[[:space:][:punct:]–—]+', ' ', 'g'
  )) AS city_key
  FROM orders
  WHERE lower(coalesce(nullif(trim(shipping_provider), ''), trim(carrier_name), '')) = 'livcash'
    AND coalesce(shipping_cost, 0) = 0
) AS missing
WHERE orders.id = missing.id
  AND coalesce(orders.shipping_cost, 0) = 0
  AND lower(coalesce(nullif(trim(orders.shipping_provider), ''), trim(orders.carrier_name), '')) = 'livcash';
