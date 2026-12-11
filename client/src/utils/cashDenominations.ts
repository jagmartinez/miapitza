/** The single list of cash denominations used by the arqueo screens and the closing ticket. USD has no coins. */
export const CASH_DENOMINATIONS = {
    bills: [1000, 500, 200, 100, 50, 20, 10],
    coins: [10, 5, 1, 0.5, 0.25],
    usdBills: [100, 50, 20, 10, 5, 1],
} as const;
