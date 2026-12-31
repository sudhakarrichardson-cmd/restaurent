import '../api/models.dart';

/// What front-of-house staff can do with an order now. Mirrors
/// packages/contracts/state-machines.mjs; the server still decides.
enum OrderAction {
  accept('Accept'),
  reject('Reject'),
  sendToKitchen('Send to kitchen now'),
  startPreparing('Start preparing'),
  markReady('Mark ready'),
  assignDelivery('Assign delivery person'),
  outForDelivery('Out for delivery'),
  delivered('Delivered'),
  deliveryFailed('Delivery failed'),
  returned('Food came back'),
  pickedUp('Picked up'),
  recordPayment('Record payment'),
  printKot('Print KOT'),
  printBill('Print bill'),
  cancel('Cancel order');

  const OrderAction(this.label);
  final String label;
}

/// First entry is the main button; the rest go in the menu.
List<OrderAction> orderActions(QueueOrder o, StaffRole? role) {
  final delivery = o.orderType == 'delivery';
  final owner = role == StaffRole.owner;
  final manager = owner || role == StaffRole.manager;
  final due = o.collectAmountPaise > 0;
  return switch (o.state) {
    'placed' || 'scheduled_pending_acceptance' => const [
        OrderAction.accept, OrderAction.reject, OrderAction.printBill,
      ],
    'scheduled' => [
        OrderAction.sendToKitchen,
        if (due) OrderAction.recordPayment,
        OrderAction.printBill,
        OrderAction.cancel,
      ],
    'accepted' || 'preparing' => [
        if (o.state == 'accepted') OrderAction.startPreparing,
        OrderAction.markReady,
        if (delivery) OrderAction.assignDelivery,
        if (due) OrderAction.recordPayment,
        OrderAction.printKot,
        OrderAction.printBill,
        if (owner || o.state == 'accepted') OrderAction.cancel,
      ],
    'ready' => [
        if (!delivery)
          OrderAction.pickedUp
        else if (o.assignedDeliveryId == null) ...[
          OrderAction.assignDelivery, OrderAction.outForDelivery,
        ] else ...[
          OrderAction.outForDelivery, OrderAction.assignDelivery,
        ],
        if (due) OrderAction.recordPayment,
        OrderAction.printKot,
        OrderAction.printBill,
        if (owner) OrderAction.cancel,
      ],
    'out_for_delivery' => [
        OrderAction.delivered,
        OrderAction.deliveryFailed,
        if (due) OrderAction.recordPayment,
        OrderAction.printBill,
      ],
    'delivery_failed' => [
        OrderAction.outForDelivery,
        OrderAction.assignDelivery,
        OrderAction.delivered,
        OrderAction.returned,
        if (due) OrderAction.recordPayment,
        OrderAction.printBill,
        OrderAction.cancel,
      ],
    'returned' => [
        OrderAction.outForDelivery,
        OrderAction.printBill,
        if (manager) OrderAction.cancel,
      ],
    _ => const [OrderAction.printBill],
  };
}
