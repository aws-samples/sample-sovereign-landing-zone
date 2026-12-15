import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import { Construct } from 'constructs';

export interface BudgetStackProps extends cdk.StackProps {
  /** Email address that receives the budget notifications. */
  readonly notificationEmail: string;
  /** Monthly budget in EUR. */
  readonly monthlyAmountEur: number;
}

/**
 * One monthly cost budget on the management account, covering the whole
 * organization through consolidated billing.
 *
 * EUSC notes:
 * - The EUSC Billing parity page only lists the Budgets *Report* and chatbot
 *   features as unavailable, so plain budgets with email notifications should
 *   work. The LZA Universal Configuration currently leaves Budgets out for the
 *   EUSC, which is why this stack is optional (`-c budgetEmail=...`).
 * - Budgets in the EUSC only accept EUR as the budget currency.
 */
export class BudgetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);

    new budgets.CfnBudget(this, 'MonthlyCostBudget', {
      budget: {
        budgetName: 'landing-zone-monthly-cost',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: props.monthlyAmountEur,
          // Budgets in the EUSC only accept EUR ("USD is not in the supported unit set: [EUR]").
          unit: 'EUR',
        },
      },
      // Two email alerts: at 80% and at 100% of actual spend.
      notificationsWithSubscribers: [80, 100].map((threshold) => ({
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [
          {
            subscriptionType: 'EMAIL',
            address: props.notificationEmail,
          },
        ],
      })),
    });
  }
}
