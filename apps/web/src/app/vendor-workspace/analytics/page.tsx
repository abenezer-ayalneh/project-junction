import { MarketplaceFooter } from '@/components/marketplace-footer'
import { MarketplaceHeader } from '@/components/marketplace-header'
import { VendorAnalytics } from '@/components/vendor-analytics'
export default function AnalyticsPage() {
	return (
		<>
			<main className="min-h-svh bg-background">
				<MarketplaceHeader />
				<section className="mx-auto max-w-3xl px-5 py-12 text-center sm:px-8">
					<h1 className="mb-8 text-3xl font-semibold tracking-tight">Vendor activity</h1>
					<VendorAnalytics />
				</section>
			</main>
			<MarketplaceFooter />
		</>
	)
}
