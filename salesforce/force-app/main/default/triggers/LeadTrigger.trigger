/** Salesforce runs this by itself whenever leads are inserted, whoever inserts
 * them. Kept to one line: logic in a class is easier to test and reuse. */
trigger LeadTrigger on Lead (before insert) {
    LeadRatingService.rateDemoRequests(Trigger.new);
}
