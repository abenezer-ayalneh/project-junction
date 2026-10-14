import { MarketplaceFooter } from '@/components/marketplace-footer'
import { MarketplaceHeader } from '@/components/marketplace-header'
import { NotificationCenter } from '@/components/notification-center'
export default function NotificationsPage() {
	return (
		<>
			<main className="min-h-svh bg-background">
				<MarketplaceHeader />
				<section className="mx-auto max-w-2xl px-5 py-12 text-center sm:px-8">
					<h1 className="mb-8 text-3xl font-semibold tracking-tight">Notifications</h1>
					<NotificationCenter />
				</section>
			</main>
			<MarketplaceFooter />
		</>
	)
}
