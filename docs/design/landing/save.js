export function save(file, type, data) {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(new Blob([data], { type }));
	link.download = file;
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
