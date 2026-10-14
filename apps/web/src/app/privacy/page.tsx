import { DataRightsCenter } from '@/components/data-rights-center'
import { MarketplaceFooter } from '@/components/marketplace-footer'
import { MarketplaceHeader } from '@/components/marketplace-header'

export default function PrivacyPage() {
	return (
		<>
			<main className="min-h-svh bg-background">
				<MarketplaceHeader />
				<section className="mx-auto max-w-2xl px-5 py-12 text-center sm:px-8">
					<h1 className="mb-8 text-3xl font-semibold tracking-tight">Your data</h1>
					<DataRightsCenter />
				</section>
			</main>
			<MarketplaceFooter />
		</>
	)
}
