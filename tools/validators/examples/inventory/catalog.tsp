import "./src/types.tsp";

namespace Shop;

model Item {
  sku: ProductId;
  quantity: Quantity;
}

model Failure {
  code: string;
  detail: string;
}

@error
model SoldOut extends Failure {
  code: "Shop.SoldOut";
  sku: ProductId;
}

model Result<T extends Failure> {
  reason: T;
}
