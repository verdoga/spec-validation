namespace Shop;

@minValue(1)
@maxValue(99)
scalar Quantity extends integer;

@pattern("^[A-Z0-9]+$")
scalar Identifier extends string;

@minLength(3)
@pattern("^P..$")
scalar ProductId extends Identifier;

enum Channel { Store, Web }
model Request {
  channel: Channel;
  quantity: Quantity;
}
