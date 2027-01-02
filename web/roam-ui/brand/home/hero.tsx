import { type CSSProperties, type Ref } from "react";
import { BuildingLogo, Lockup } from "./building-logo.tsx";
import styles from "./hero.module.css";

export type HeroProps = { readonly unit?: string; readonly heroRef?: Ref<HTMLElement>; readonly animate?: boolean };

const ignoreBuilt = () => {};

export function Hero({ unit, heroRef, animate = false }: HeroProps) {
	return (
		<header data-home-hero="" ref={heroRef} className={styles.hero}
			style={unit ? { "--lock": unit } as CSSProperties : undefined}>
			<h1 className={styles.line} aria-label="Ribo">
				{animate ? <BuildingLogo built={false} onBuilt={ignoreBuilt} /> : <Lockup />}
			</h1>
		</header>
	);
}
