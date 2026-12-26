/** Custom message that `nexus-remind` adds to the session and tidy draws as a card. */
export const NEXUS_REMINDER_MSG_TYPE = "nexus-reminder";

/** Message details. `deliveryId` is also the durable receipt that stops a second delivery. */
export interface NexusReminderDetails {
	deliveryId: string;
	reminderId: string;
	scheduled: string;
	message: string;
}
