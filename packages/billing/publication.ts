import twitterText from 'twitter-text';
import type { CreditPolicy } from './policy.ts';

export function publicationCost(costs: CreditPolicy['costs'] | undefined, provider: string, body: string) {
  const rates = costs?.[provider];
  if (rates?.publish === undefined) return undefined;
  return rates.publishWithLink !== undefined && twitterText.extractUrls(body).length
    ? rates.publishWithLink : rates.publish;
}
