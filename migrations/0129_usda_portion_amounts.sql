-- USDA portions were cached without their amount when the unit came in the
-- portion's modifier: "3 oz" at 85 g was stored as "oz", so one ounce logged
-- three. The amount isn't in the row, so the portions of every USDA food with
-- such a label are deleted and read from USDA again when the food is next
-- opened (server/services/nutrition/foodDetail.ts). Portions an athlete added
-- (created_by_user_id set) stay, and so do diary entries: they store grams,
-- not a serving id. Survey foods' "Quantity not specified" matches too, and
-- comes back unchanged.
--
-- Safe to run again: rows re-read since start with their amount.
DELETE FROM "food_servings" s
USING "foods" f
WHERE f.id = s.food_id
  AND f.source = 'usda'
  AND s.created_by_user_id IS NULL
  AND EXISTS (
    SELECT 1 FROM "food_servings" bare
    WHERE bare.food_id = s.food_id
      AND bare.created_by_user_id IS NULL
      AND bare.label !~ '^[0-9]'
  );
