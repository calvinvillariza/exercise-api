/**
 * Rates demo requests: Hot if the company already has a lead, otherwise Warm.
 * Leads added by hand (no External_Id__c) or already rated are left alone.
 */
public with sharing class LeadRatingService {
    public static void rateDemoRequests(List<Lead> newLeads) {
        List<Lead> toRate = new List<Lead>();
        Set<String> companies = new Set<String>();

        for (Lead lead : newLeads) {
            if (lead.External_Id__c == null || lead.Rating != null || lead.Company == null) {
                continue;
            }
            toRate.add(lead);
            companies.add(lead.Company);
        }
        if (toRate.isEmpty()) {
            return;
        }

        // One query for the whole batch, never one per lead: Salesforce passes
        // up to 200 leads at once and allows 100 queries per transaction.
        Set<String> knownCompanies = new Set<String>();
        for (AggregateResult row : [
            SELECT Company company
            FROM Lead
            WHERE Company IN :companies
            GROUP BY Company
        ]) {
            knownCompanies.add(key((String) row.get('company')));
        }

        for (Lead lead : toRate) {
            // add() is false if the company was already there, so a second lead
            // from the same company in this same batch is Hot too.
            Boolean isNewCompany = knownCompanies.add(key(lead.Company));
            // No update needed: a "before" trigger's changes are saved with the lead.
            lead.Rating = isNewCompany ? 'Warm' : 'Hot';
        }
    }

    /** SOQL ignores case when comparing text, but an Apex Set does not. */
    private static String key(String company) {
        return company.trim().toLowerCase();
    }
}
