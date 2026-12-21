import type { Config } from "tailwindcss";

const color = (variable: string) => `rgb(var(${variable}) / <alpha-value>)`;

const config: Config = {
  darkMode: "class",
  content: [
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        primary: {
          50: color("--color-primary-50"),
          100: color("--color-primary-100"),
          200: color("--color-primary-200"),
          300: color("--color-primary-300"),
          400: color("--color-primary-400"),
          500: color("--color-primary-500"),
          600: color("--color-primary-600"),
          700: color("--color-primary-700"),
          800: color("--color-primary-800"),
          900: color("--color-primary-900"),
          950: color("--color-primary-950"),
        },
        accent: {
          green: color("--color-accent-green"),
          red: color("--color-accent-red"),
          yellow: color("--color-accent-yellow"),
        },
        surface: {
          DEFAULT: color("--color-surface"),
          card: color("--color-surface-card"),
          hover: color("--color-surface-hover"),
          border: color("--color-surface-border"),
        },
        slate: {
          100: color("--color-text-primary"),
          200: color("--color-text-secondary"),
          300: color("--color-text-secondary"),
          400: color("--color-text-secondary"),
          500: color("--color-text-muted"),
          600: color("--color-text-subtle"),
          700: color("--color-text-subtle"),
        },
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "sans-serif"],
        heading: ["Space Grotesk", "system-ui", "sans-serif"],
      },
      borderRadius: {
        "navbar": "0 0 16px 16px",
      },
    },
  },
  plugins: [],
};

export default config;
