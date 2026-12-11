import type { PaymentMethodRepository, PaymentMethodType } from "../repositories/paymentMethodRepository.js";

export function createPaymentMethodService(paymentMethods: PaymentMethodRepository) {
    return {
        create: (userId: string, type: PaymentMethodType, nickname: string | null) => paymentMethods.create(userId, type, nickname),
        list: (userId: string, activeOnly: boolean) => paymentMethods.list(userId, activeOnly),
        // No email: removing a method changes no subscription (Story 12).
        deactivate: (userId: string, id: string) => paymentMethods.deactivate(userId, id),
    };
}

export type PaymentMethodService = ReturnType<typeof createPaymentMethodService>;
