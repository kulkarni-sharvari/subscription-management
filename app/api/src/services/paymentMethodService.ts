import type { PaymentMethodRepository, PaymentMethodType } from "../repositories/paymentMethodRepository.js";

export function createPaymentMethodService(paymentMethods: PaymentMethodRepository) {
    return {
        create: (userId: string, type: PaymentMethodType, nickname: string | null) => paymentMethods.create(userId, type, nickname),
        list: (userId: string, activeOnly: boolean) => paymentMethods.list(userId, activeOnly),
        // Story 12. No email: removing a method changes no subscription.
        deactivate: (userId: string, id: string) => paymentMethods.deactivate(userId, id),
    };
}

export type PaymentMethodService = ReturnType<typeof createPaymentMethodService>;
